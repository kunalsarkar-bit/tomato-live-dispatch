import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ILocationStore, RiderLocationSnapshot } from '../location/locationStore.js';
import type { ClaimedDispatchJob, DispatchQueue } from '../queue/dispatchQueue.js';
import type { TrackingHub } from '../realtime/trackingHub.js';
import type { OfferRecord, OrderRecord, RiderRecord } from '../types.js';
import { generateId } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { estimateEtaSeconds, haversineMeters, isRouteBatchCompatible } from '../utils/geo.js';

export class DispatchService {
  private pollTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly dispatchQueue: DispatchQueue,
    private readonly locationStore: ILocationStore,
    private readonly trackingHub: TrackingHub
  ) {}

  public start(): void {
    this.dispatchQueue.onWake(() => {
      void this.tick();
    });

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.tick();
      }, 200);
      this.pollTimer.unref();
    }
  }

  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
  }

  public async tick(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    let drainedFullBatch = false;
    try {
      this.expireTimedOutOffers();
      const jobs = this.dispatchQueue.claimDueJobs(100);
      drainedFullBatch = jobs.length === 100;
      for (const job of jobs) {
        await this.processJob(job);
      }
    } catch (err) {
      console.error('Dispatch tick error:', err);
    } finally {
      this.isProcessing = false;
      if (drainedFullBatch) {
        setImmediate(() => {
          void this.tick();
        });
      }
    }
  }

  public expireTimedOutOffers(): void {
    const now = Date.now();
    const expired = this.db.db
      .prepare(
        `SELECT id, order_id, rider_id FROM delivery_offers
         WHERE status = 'PENDING' AND expires_at <= ?`
      )
      .all(now) as Array<{ id: string; order_id: string; rider_id: string }>;

    for (const offer of expired) {
      const changed = this.db.withTransaction(() => {
        const res = this.db.db
          .prepare(
            `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
          )
          .run(now, offer.id);
        if (res.changes === 1) {
          this.db.db
            .prepare(
              'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?)'
            )
            .run(offer.order_id, offer.rider_id, 'OFFER_EXPIRED', 'Offer timed out after 30s', now);
          return true;
        }
        return false;
      });

      if (changed) {
        const timer = this.expiryTimers.get(offer.id);
        if (timer) {
          clearTimeout(timer);
          this.expiryTimers.delete(offer.id);
        }
        const order = this.db.db
          .prepare('SELECT status, rider_id FROM orders WHERE id = ?')
          .get(offer.order_id) as { status: string; rider_id: string | null } | undefined;
        if (order && order.status === 'READY' && order.rider_id === null) {
          this.dispatchQueue.rescheduleOrderImmediate(offer.order_id, offer.rider_id);
        }
      }
    }
  }

  private async processJob(job: ClaimedDispatchJob): Promise<void> {
    const order = this.db.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(job.order_id) as OrderRecord | undefined;

    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      this.dispatchQueue.completeFenced(job.id, job.claim_token);
      return;
    }

    // Check if an active unexpired PENDING offer already exists
    const now = Date.now();
    const existingPending = this.db.db
      .prepare(
        `SELECT id, expires_at FROM delivery_offers WHERE order_id = ? AND status = 'PENDING'`
      )
      .get(order.id) as { id: string; expires_at: number } | undefined;

    if (existingPending && existingPending.expires_at > now) {
      this.dispatchQueue.rescheduleFenced({
        jobId: job.id,
        claimToken: job.claim_token,
        nextRunAt: existingPending.expires_at + 20,
        excludedRiders: job.excluded_riders,
      });
      return;
    }

    // Surge-aware radius calculation
    const surgeMultiplier = this.computeSurgeMultiplier();
    const baseRadius = this.config.dispatchSearchRadiusMeters;
    const maxRadius = this.config.dispatchMaxRadiusMeters;
    const radii =
      surgeMultiplier >= 1.3
        ? [baseRadius * 2, maxRadius]
        : [baseRadius, baseRadius * 2, maxRadius];

    const candidate = await this.findBestCandidate(order, radii, job.excluded_riders, surgeMultiplier);

    if (!candidate) {
      // No available rider right now; if we excluded riders, reset exclusion after a cycle so freed riders can be tried
      const nextExcluded =
        job.attempt_count % 3 === 0 ? [] : job.excluded_riders;
      const retryDelay = Math.min(2000, 400 + job.attempt_count * 250);

      this.db.withTransaction(() => {
        this.db.db
          .prepare(
            'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, NULL, ?, ?, ?)'
          )
          .run(
            order.id,
            'NO_AVAILABLE_RIDER',
            `No eligible rider within ${maxRadius}m (attempt ${job.attempt_count})`,
            now
          );
      });

      this.dispatchQueue.rescheduleFenced({
        jobId: job.id,
        claimToken: job.claim_token,
        nextRunAt: now + retryDelay,
        excludedRiders: nextExcluded,
        lastError: 'NO_AVAILABLE_RIDER',
      });
      return;
    }

    // Atomically create offer inside DB transaction
    const offerId = generateId('off');
    const expiresAt = now + this.config.offerTimeoutMs;

    const created = this.db.withTransaction(() => {
      const freshOrder = this.db.db
        .prepare('SELECT status, rider_id FROM orders WHERE id = ?')
        .get(order.id) as { status: string; rider_id: string | null } | undefined;
      if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.rider_id !== null) {
        return 'ORDER_UNAVAILABLE' as const;
      }

      const rider = this.db.db
        .prepare(
          `SELECT r.*, (
             SELECT COUNT(*) FROM delivery_offers o
             WHERE o.rider_id = r.id AND o.status = 'PENDING' AND o.expires_at > ?
           ) AS pending_offers
           FROM riders r
           WHERE r.id = ?`
        )
        .get(now, candidate.riderId) as (RiderRecord & { pending_offers: number }) | undefined;

      if (
        !rider ||
        rider.online !== 1 ||
        rider.active_orders_count + rider.pending_offers >= rider.capacity
      ) {
        return 'RIDER_BUSY' as const;
      }

      // Expire any stale pending offer if somehow present
      this.db.db
        .prepare(
          `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = ? WHERE order_id = ? AND status = 'PENDING' AND expires_at <= ?`
        )
        .run(now, order.id, now);

      try {
        this.db.db
          .prepare(
            `INSERT INTO delivery_offers (id, order_id, rider_id, status, distance_meters, batch_id, created_at, expires_at)
             VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?)`
          )
          .run(
            offerId,
            order.id,
            candidate.riderId,
            candidate.distanceMeters,
            candidate.batchId,
            now,
            expiresAt
          );
      } catch {
        return 'OFFER_CONFLICT' as const;
      }

      this.db.db
        .prepare(
          'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(
          order.id,
          candidate.riderId,
          candidate.batchId ? 'BATCHED_OFFER_SENT' : 'OFFER_SENT',
          `Distance ${Math.round(candidate.distanceMeters)}m, surge ${surgeMultiplier}x`,
          now
        );

      return 'CREATED' as const;
    });

    if (created === 'ORDER_UNAVAILABLE') {
      this.dispatchQueue.completeFenced(job.id, job.claim_token);
      return;
    }

    if (created !== 'CREATED') {
      this.dispatchQueue.rescheduleFenced({
        jobId: job.id,
        claimToken: job.claim_token,
        nextRunAt: now + 100,
        excludedRiders: job.excluded_riders,
      });
      this.dispatchQueue.wake();
      return;
    }

    // Reschedule job to wake at offer expiration (single durable scheduler) + fast local wakeup
    this.dispatchQueue.rescheduleFenced({
      jobId: job.id,
      claimToken: job.claim_token,
      nextRunAt: expiresAt + 15,
      excludedRiders: [...job.excluded_riders, candidate.riderId],
      lastError: null,
    });

    const timer = setTimeout(() => {
      this.expiryTimers.delete(offerId);
      void this.tick();
    }, this.config.offerTimeoutMs + 20);
    timer.unref();
    this.expiryTimers.set(offerId, timer);
  }

  private async findBestCandidate(
    order: OrderRecord,
    radii: number[],
    excludedRiderIds: string[],
    surgeMultiplier: number
  ): Promise<{ riderId: string; distanceMeters: number; batchId: string | null } | null> {
    const excluded = new Set(excludedRiderIds);
    const now = Date.now();

    for (const radius of radii) {
      const nearby = await this.locationStore.findNearest(
        order.pickup_lat,
        order.pickup_lng,
        radius,
        100
      );
      if (nearby.length === 0) continue;

      let bestIdle: { riderId: string; distanceMeters: number } | null = null;
      let bestBatched: { riderId: string; distanceMeters: number; batchId: string; score: number } | null =
        null;
      let bestAvailable: { riderId: string; distanceMeters: number; pendingOffers: number } | null = null;

      for (const cand of nearby) {
        if (excluded.has(cand.riderId)) continue;

        const rider = this.db.db
          .prepare(
            `SELECT r.id, r.capacity, r.active_orders_count, r.online, r.enabled,
                    (SELECT COUNT(*) FROM delivery_offers o
                     WHERE o.rider_id = r.id AND o.status = 'PENDING' AND o.expires_at > ?) AS pending_offers
             FROM riders r WHERE r.id = ?`
          )
          .get(now, cand.riderId) as
          | {
              id: string;
              capacity: number;
              active_orders_count: number;
              online: number;
              enabled: number;
              pending_offers: number;
            }
          | undefined;

        if (!rider || rider.online !== 1 || rider.enabled !== 1) continue;
        if (rider.active_orders_count + rider.pending_offers >= rider.capacity) continue;

        // Track best general rider with remaining capacity (preferring fewer pending offers)
        if (
          !bestAvailable ||
          (rider.pending_offers === 0 && bestAvailable.pendingOffers > 0) ||
          (rider.pending_offers === bestAvailable.pendingOffers &&
            cand.distanceMeters < bestAvailable.distanceMeters)
        ) {
          bestAvailable = {
            riderId: cand.riderId,
            distanceMeters: cand.distanceMeters,
            pendingOffers: rider.pending_offers,
          };
        }

        // Idle rider with zero active orders and zero pending offers
        if (rider.active_orders_count === 0 && rider.pending_offers === 0) {
          if (!bestIdle || cand.distanceMeters < bestIdle.distanceMeters) {
            bestIdle = { riderId: cand.riderId, distanceMeters: cand.distanceMeters };
          }
          continue;
        }

        // Route-batching check: rider has 1 active order and capacity >= 2
        if (rider.active_orders_count === 1 && rider.capacity >= 2 && rider.pending_offers === 0) {
          const activeOrder = this.db.db
            .prepare(
              `SELECT id, batch_id, pickup_lat, pickup_lng, delivery_lat, delivery_lng
               FROM orders
               WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
               LIMIT 1`
            )
            .get(rider.id) as
            | {
                id: string;
                batch_id: string | null;
                pickup_lat: number;
                pickup_lng: number;
                delivery_lat: number;
                delivery_lng: number;
              }
            | undefined;

          if (activeOrder) {
            const compat = isRouteBatchCompatible(
              { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
              { lat: activeOrder.delivery_lat, lng: activeOrder.delivery_lng },
              { lat: order.pickup_lat, lng: order.pickup_lng },
              { lat: order.delivery_lat, lng: order.delivery_lng }
            );
            if (compat.compatible) {
              const score = cand.distanceMeters + compat.detourMeters * (surgeMultiplier > 1.2 ? 0.15 : 0.4);
              const batchId = activeOrder.batch_id || generateId('bat');
              if (!bestBatched || score < bestBatched.score) {
                bestBatched = {
                  riderId: rider.id,
                  distanceMeters: cand.distanceMeters,
                  batchId,
                  score,
                };
              }
            }
          }
        }
      }

      if (bestIdle && bestBatched) {
        // Under surge or if batched rider is significantly closer, prefer batch; otherwise prefer idle nearest rider
        if (surgeMultiplier >= 1.25 && bestBatched.distanceMeters <= bestIdle.distanceMeters + 400) {
          return {
            riderId: bestBatched.riderId,
            distanceMeters: bestBatched.distanceMeters,
            batchId: bestBatched.batchId,
          };
        }
        return { riderId: bestIdle.riderId, distanceMeters: bestIdle.distanceMeters, batchId: null };
      }

      if (bestIdle) {
        return { riderId: bestIdle.riderId, distanceMeters: bestIdle.distanceMeters, batchId: null };
      }

      if (bestBatched) {
        return {
          riderId: bestBatched.riderId,
          distanceMeters: bestBatched.distanceMeters,
          batchId: bestBatched.batchId,
        };
      }

      if (bestAvailable) {
        return {
          riderId: bestAvailable.riderId,
          distanceMeters: bestAvailable.distanceMeters,
          batchId: null,
        };
      }
    }

    return null;
  }

  public getRiderOffers(riderId: string): Array<{
    offer_id: string;
    order_id: string;
    distance_meters: number;
    expires_at: string;
    batch_id: string | null;
  }> {
    this.expireTimedOutOffers();
    const now = Date.now();
    const rows = this.db.db
      .prepare(
        `SELECT o.id AS offer_id, o.order_id, o.distance_meters, o.expires_at, o.batch_id
         FROM delivery_offers o
         JOIN orders ord ON ord.id = o.order_id
         WHERE o.rider_id = ?
           AND o.status = 'PENDING'
           AND o.expires_at > ?
           AND ord.status = 'READY'
           AND ord.rider_id IS NULL
         ORDER BY o.created_at ASC`
      )
      .all(riderId, now) as Array<{
      offer_id: string;
      order_id: string;
      distance_meters: number;
      expires_at: number;
      batch_id: string | null;
    }>;

    return rows.map((r) => ({
      offer_id: r.offer_id,
      order_id: r.order_id,
      distance_meters: Math.round(r.distance_meters),
      expires_at: new Date(r.expires_at).toISOString(),
      batch_id: r.batch_id,
    }));
  }

  public async acceptOffer(
    riderId: string,
    offerId: string
  ): Promise<{
    order_id: string;
    rider_id: string;
    offer_id: string;
    status: string;
    eta_seconds: number | null;
    batch_id: string | null;
  }> {
    const preLookup = this.db.db
      .prepare('SELECT id, rider_id, order_id FROM delivery_offers WHERE id = ?')
      .get(offerId) as { id: string; rider_id: string; order_id: string } | undefined;

    if (!preLookup) {
      throw new AppError(404, 'NOT_FOUND', 'Offer not found');
    }
    if (preLookup.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }

    // Check rider location freshness outside DB transaction
    const riderLoc = await this.locationStore.getCurrent(riderId);
    if (!riderLoc) {
      throw new AppError(409, 'BAD_REQUEST', 'Rider is offline; send a location ping before accepting');
    }

    let expiredDuringAcceptOrderId: string | null = null;

    const result = this.db.withTransaction(() => {
      const now = Date.now();
      const offer = this.db.db
        .prepare('SELECT * FROM delivery_offers WHERE id = ?')
        .get(offerId) as OfferRecord | undefined;

      if (!offer) {
        throw new AppError(404, 'NOT_FOUND', 'Offer not found');
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && now >= offer.expires_at)) {
        if (offer.status === 'PENDING') {
          this.db.db
            .prepare(`UPDATE delivery_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`)
            .run(now, offerId);
          this.db.db
            .prepare(
              'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?)'
            )
            .run(offer.order_id, riderId, 'LATE_ACCEPT_REJECTED', 'Rider attempted accept after 30s timeout', now);
          expiredDuringAcceptOrderId = offer.order_id;
        }
        return { expired: true as const };
      }

      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_ALREADY_TAKEN', `Offer is already ${offer.status}`);
      }

      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(offer.order_id) as OrderRecord | undefined;
      if (!order || order.status !== 'READY') {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order is no longer READY for pickup');
      }
      if (order.rider_id !== null) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to a rider');
      }

      const rider = this.db.db
        .prepare('SELECT * FROM riders WHERE id = ?')
        .get(riderId) as RiderRecord | undefined;
      if (!rider || rider.enabled !== 1) {
        throw new AppError(403, 'FORBIDDEN', 'Rider account is unavailable');
      }
      if (rider.active_orders_count >= rider.capacity) {
        throw new AppError(
          409,
          'CAPACITY_EXCEEDED',
          `Rider has reached maximum capacity (${rider.capacity})`
        );
      }

      // Atomic conditional updates enforcing single-assignment & capacity invariants
      const offerUpdate = this.db.db
        .prepare(
          `UPDATE delivery_offers SET status = 'ACCEPTED', responded_at = ?
           WHERE id = ? AND rider_id = ? AND status = 'PENDING' AND ? < expires_at`
        )
        .run(now, offerId, riderId, now);
      if (offerUpdate.changes !== 1) {
        throw new AppError(409, 'OFFER_ALREADY_TAKEN', 'Offer could not be accepted');
      }

      const riderUpdate = this.db.db
        .prepare(
          `UPDATE riders SET active_orders_count = active_orders_count + 1
           WHERE id = ? AND active_orders_count < capacity`
        )
        .run(riderId);
      if (riderUpdate.changes !== 1) {
        throw new AppError(409, 'CAPACITY_EXCEEDED', 'Rider capacity exceeded');
      }

      const etaSeconds = estimateEtaSeconds({
        status: 'READY',
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
        riderLocation: { lat: riderLoc.lat, lng: riderLoc.lng },
        riderSpeedMps: riderLoc.speedMps,
        surgeMultiplier: order.surge_multiplier,
      });

      const orderUpdate = this.db.db
        .prepare(
          `UPDATE orders
           SET rider_id = ?, assigned_at = ?, batch_id = COALESCE(batch_id, ?), eta_seconds = ?, updated_at = ?
           WHERE id = ? AND rider_id IS NULL AND status = 'READY'`
        )
        .run(riderId, now, offer.batch_id, etaSeconds, now, order.id);
      if (orderUpdate.changes !== 1) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was already assigned');
      }

      const assignmentId = generateId('asg');
      this.db.db
        .prepare(
          `INSERT INTO delivery_assignments (id, order_id, rider_id, offer_id, status, assigned_at)
           VALUES (?, ?, ?, ?, 'ACTIVE', ?)`
        )
        .run(assignmentId, order.id, riderId, offerId, now);

      // Cancel any other pending offers for the same order & link batch_id if batched
      this.db.db
        .prepare(
          `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND id != ? AND status = 'PENDING'`
        )
        .run(now, order.id, offerId);

      if (offer.batch_id) {
        this.db.db
          .prepare(
            `UPDATE orders SET batch_id = ? WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP') AND batch_id IS NULL`
          )
          .run(offer.batch_id, riderId);
      }

      this.dispatchQueue.completeForOrderInTx(order.id);

      this.db.db
        .prepare(
          'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(order.id, riderId, 'OFFER_ACCEPTED', `Assigned via offer ${offerId}`, now);

      return {
        expired: false as const,
        order_id: order.id,
        rider_id: riderId,
        offer_id: offerId,
        status: 'READY',
        eta_seconds: etaSeconds,
        batch_id: offer.batch_id,
      };
    });

    if (result.expired) {
      if (expiredDuringAcceptOrderId) {
        this.dispatchQueue.rescheduleOrderImmediate(expiredDuringAcceptOrderId, riderId);
      }
      throw new AppError(410, 'OFFER_EXPIRED', 'Offer has expired after the 30-second acceptance window');
    }

    const timer = this.expiryTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(offerId);
    }

    this.trackingHub.publish(result.order_id, 'rider_assigned', {
      order_id: result.order_id,
      rider_id: result.rider_id,
      rider_location: {
        lat: riderLoc.lat,
        lng: riderLoc.lng,
        updated_at: riderLoc.lastSeenAt,
      },
      eta_seconds: result.eta_seconds,
      eta_at:
        result.eta_seconds !== null
          ? new Date(Date.now() + result.eta_seconds * 1000).toISOString()
          : null,
      batch_id: result.batch_id,
      timestamp: new Date().toISOString(),
    });

    return result;
  }

  public rejectOffer(riderId: string, offerId: string): { rejected: true; order_id: string } {
    const now = Date.now();
    const res = this.db.withTransaction(() => {
      const offer = this.db.db
        .prepare('SELECT * FROM delivery_offers WHERE id = ?')
        .get(offerId) as OfferRecord | undefined;
      if (!offer) {
        throw new AppError(404, 'NOT_FOUND', 'Offer not found');
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_ALREADY_TAKEN', `Offer is already ${offer.status}`);
      }

      this.db.db
        .prepare(`UPDATE delivery_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?`)
        .run(now, offerId);
      this.db.db
        .prepare(
          'INSERT INTO dispatch_attempts (order_id, rider_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(offer.order_id, riderId, 'OFFER_REJECTED', 'Rider declined offer', now);
      return offer.order_id;
    });

    const timer = this.expiryTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(offerId);
    }

    this.dispatchQueue.rescheduleOrderImmediate(res, riderId);
    return { rejected: true, order_id: res };
  }

  public async onRiderLocationUpdated(
    riderId: string,
    pos: { lat: number; lng: number; speed?: number | null; heading?: number | null }
  ): Promise<RiderLocationSnapshot> {
    const riderExists = this.db.db
      .prepare('SELECT id FROM riders WHERE id = ?')
      .get(riderId) as { id: string } | undefined;
    if (!riderExists) {
      throw new AppError(404, 'NOT_FOUND', 'Rider not found');
    }

    const snapshot = await this.locationStore.update(riderId, {
      lat: pos.lat,
      lng: pos.lng,
      speedMps: pos.speed ?? null,
      heading: pos.heading ?? null,
    });

    // Fan out live ETA & location updates to any active orders assigned to this rider
    const activeOrders = this.db.db
      .prepare(
        `SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`
      )
      .all(riderId) as unknown as OrderRecord[];

    for (const order of activeOrders) {
      const target =
        order.status === 'PICKED_UP'
          ? { lat: order.delivery_lat, lng: order.delivery_lng }
          : { lat: order.pickup_lat, lng: order.pickup_lng };
      const distMeters = Math.round(
        haversineMeters({ lat: snapshot.lat, lng: snapshot.lng }, target)
      );

      const etaSeconds = estimateEtaSeconds({
        status: order.status,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
        riderLocation: { lat: snapshot.lat, lng: snapshot.lng },
        riderSpeedMps: snapshot.speedMps,
        surgeMultiplier: order.surge_multiplier,
        batchedExtraStopMeters: activeOrders.length > 1 ? 800 : 0,
      });

      if (etaSeconds !== null) {
        this.db.db
          .prepare('UPDATE orders SET eta_seconds = ? WHERE id = ?')
          .run(etaSeconds, order.id);
      }

      this.trackingHub.publish(order.id, 'location', {
        order_id: order.id,
        status: order.status,
        rider_id: riderId,
        location: { lat: snapshot.lat, lng: snapshot.lng },
        distance_to_target_meters: distMeters,
        eta_seconds: etaSeconds,
        eta_at:
          etaSeconds !== null ? new Date(Date.now() + etaSeconds * 1000).toISOString() : null,
        timestamp: new Date().toISOString(),
      });
    }

    return snapshot;
  }

  public computeSurgeMultiplier(): number {
    const waitingRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL`)
      .get() as { cnt: number };
    const capRow = this.db.db
      .prepare(
        `SELECT COALESCE(SUM(capacity - active_orders_count), 0) AS free_slots
         FROM riders WHERE online = 1 AND enabled = 1`
      )
      .get() as { free_slots: number };

    const waiting = waitingRow.cnt;
    const freeSlots = Math.max(1, capRow.free_slots);
    const ratio = waiting / freeSlots;
    if (ratio <= 0.6) return 1.0;
    return Number(Math.min(2.5, 1.0 + (ratio - 0.6) * 0.5).toFixed(2));
  }
}
