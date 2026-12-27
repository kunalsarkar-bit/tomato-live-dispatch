import type { AppDatabase } from '../db/database.js';
import type { ILocationStore } from '../location/locationStore.js';
import type { DispatchQueue } from '../queue/dispatchQueue.js';
import type { TrackingHub } from '../realtime/trackingHub.js';
import type { AuthUser, LatLng, OrderDTO, OrderItem, OrderRecord, OrderStatus } from '../types.js';
import { canonicalJsonHash, generateId } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { estimateEtaSeconds } from '../utils/geo.js';

const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface CreateOrderInput {
  restaurant_id: string;
  items?: Array<{
    item_id?: string;
    name?: string;
    quantity?: number;
    qty?: number;
    price?: number;
    unit_price?: number;
  }>;
  total?: number;
  delivery_location?: LatLng;
}

export class OrderService {
  constructor(
    private readonly db: AppDatabase,
    private readonly dispatchQueue: DispatchQueue,
    private readonly locationStore: ILocationStore,
    private readonly trackingHub: TrackingHub
  ) {}

  public static validateIdempotencyKey(rawKey: string | string[] | undefined): string {
    const val = Array.isArray(rawKey) ? rawKey[0] : rawKey;
    if (typeof val !== 'string') {
      throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header is required');
    }
    const trimmed = val.trim();
    if (trimmed.length === 0 || trimmed.length > 255) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key must be between 1 and 255 characters');
    }
    for (let i = 0; i < trimmed.length; i++) {
      const code = trimmed.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key contains invalid control characters');
      }
    }
    return trimmed;
  }

  public async createOrder(
    actor: AuthUser,
    rawIdempotencyKey: string | string[] | undefined,
    input: CreateOrderInput
  ): Promise<{ order: OrderDTO; statusCode: number; replayed: boolean }> {
    if (actor.role !== 'customer' && actor.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only customers can place orders');
    }
    const idempotencyKey = OrderService.validateIdempotencyKey(rawIdempotencyKey);

    const normalized = this.normalizeOrderInput(actor.sub, input);
    const requestHash = canonicalJsonHash(normalized);

    const result = this.db.withTransaction(() => {
      const existingIdem = this.db.db
        .prepare(
          'SELECT request_hash, order_id, response_status, response_body FROM idempotency_records WHERE customer_id = ? AND idempotency_key = ?'
        )
        .get(actor.sub, idempotencyKey) as
        | {
            request_hash: string;
            order_id: string;
            response_status: number | null;
            response_body: string | null;
          }
        | undefined;

      if (existingIdem) {
        if (existingIdem.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        if (existingIdem.response_body && existingIdem.response_status) {
          return {
            order: JSON.parse(existingIdem.response_body) as OrderDTO,
            statusCode: existingIdem.response_status,
            replayed: true,
          };
        }
        const existingOrder = this.db.db
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(existingIdem.order_id) as OrderRecord | undefined;
        if (existingOrder) {
          return {
            order: this.toOrderDto(existingOrder, null),
            statusCode: 201,
            replayed: true,
          };
        }
      }

      const restaurant = this.db.db
        .prepare('SELECT id, lat, lng, enabled FROM restaurants WHERE id = ?')
        .get(normalized.restaurant_id) as
        | { id: string; lat: number; lng: number; enabled: number }
        | undefined;
      if (!restaurant) {
        throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
      }
      if (restaurant.enabled !== 1) {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Restaurant is currently unavailable');
      }

      const customer = this.db.db
        .prepare('SELECT id, default_lat, default_lng FROM customers WHERE id = ?')
        .get(actor.sub) as { id: string; default_lat: number; default_lng: number } | undefined;
      if (!customer) {
        throw new AppError(404, 'NOT_FOUND', 'Customer account not found');
      }

      const deliveryLat = normalized.delivery_location?.lat ?? customer.default_lat;
      const deliveryLng = normalized.delivery_location?.lng ?? customer.default_lng;
      const now = Date.now();
      const orderId = generateId('ord');
      const surgeMultiplier = this.computeCurrentSurgeMultiplier();

      const etaSeconds = estimateEtaSeconds({
        status: 'PLACED',
        pickup: { lat: restaurant.lat, lng: restaurant.lng },
        delivery: { lat: deliveryLat, lng: deliveryLng },
        surgeMultiplier,
      });

      this.db.db
        .prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, rider_id, status, payment_status,
             items_json, total, pickup_lat, pickup_lng, delivery_lat, delivery_lng,
             eta_seconds, surge_multiplier, placed_at, updated_at
           ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          orderId,
          customer.id,
          restaurant.id,
          JSON.stringify(normalized.items),
          normalized.total,
          restaurant.lat,
          restaurant.lng,
          deliveryLat,
          deliveryLng,
          etaSeconds,
          surgeMultiplier,
          now,
          now
        );

      this.db.db
        .prepare(
          'INSERT INTO order_events (order_id, from_status, to_status, actor_id, reason, created_at) VALUES (?, NULL, ?, ?, ?, ?)'
        )
        .run(orderId, 'PLACED', actor.sub, 'ORDER_CREATED', now);

      const created = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as OrderRecord;
      const dto = this.toOrderDto(created, null);

      this.db.db
        .prepare(
          `INSERT INTO idempotency_records (customer_id, idempotency_key, request_hash, order_id, response_status, response_body, created_at)
           VALUES (?, ?, ?, ?, 201, ?, ?)`
        )
        .run(actor.sub, idempotencyKey, requestHash, orderId, JSON.stringify(dto), now);

      return { order: dto, statusCode: 201, replayed: false };
    });

    return result;
  }

  public async getOrder(actor: AuthUser, orderId: string): Promise<OrderDTO> {
    const order = this.db.db
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as OrderRecord | undefined;
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    this.assertReadAccess(actor, order);
    const riderLoc = order.rider_id ? await this.locationStore.getCurrent(order.rider_id) : null;
    return this.toOrderDto(order, riderLoc);
  }

  public async updateStatus(
    actor: AuthUser,
    orderId: string,
    targetStatus: OrderStatus
  ): Promise<OrderDTO> {
    const outcome = this.db.withTransaction(() => {
      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as OrderRecord | undefined;
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found');
      }

      const hasHistoricalAssignment =
        actor.role === 'rider' &&
        Boolean(
          this.db.db
            .prepare('SELECT 1 FROM delivery_assignments WHERE order_id = ? AND rider_id = ? LIMIT 1')
            .get(orderId, actor.sub)
        );
      const hasActiveAssignment = actor.role === 'rider' && order.rider_id === actor.sub;

      // 1. Resource ownership check first (prevents cross-actor order probing)
      const isOwner =
        actor.role === 'admin' ||
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && order.restaurant_id === actor.sub) ||
        (actor.role === 'rider' &&
          (hasActiveAssignment ||
            (order.status === 'DELIVERED' && targetStatus === 'DELIVERED' && hasHistoricalAssignment)));

      if (!isOwner) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to update this order');
      }

      // 2. Repeated DELIVERED by historically assigned rider is an idempotent no-op
      if (
        order.status === 'DELIVERED' &&
        targetStatus === 'DELIVERED' &&
        actor.role === 'rider' &&
        hasHistoricalAssignment
      ) {
        return { order, previousStatus: order.status, changed: false };
      }

      // 3. Enforce legal state machine transitions
      const allowedTargets = LEGAL_TRANSITIONS[order.status] ?? [];
      if (!allowedTargets.includes(targetStatus)) {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Cannot transition order from ${order.status} to ${targetStatus}`
        );
      }

      // 4. Role permissions per transition
      this.assertTransitionRole(order.status, targetStatus, actor.role, hasActiveAssignment);

      // 5. Payment prerequisite before restaurant accepts
      if (order.status === 'PLACED' && targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
        throw new AppError(
          409,
          'PAYMENT_REQUIRED',
          'Order cannot be accepted until payment succeeds'
        );
      }

      const now = Date.now();
      let etaSeconds = order.eta_seconds;

      if (targetStatus === 'READY') {
        etaSeconds = estimateEtaSeconds({
          status: 'READY',
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
          surgeMultiplier: order.surge_multiplier,
        });
        this.db.db
          .prepare('UPDATE orders SET status = ?, ready_at = ?, eta_seconds = ?, updated_at = ? WHERE id = ?')
          .run('READY', now, etaSeconds, now, orderId);
        // Atomic dispatch enqueue in same transaction as READY commit
        this.dispatchQueue.enqueueInTx(orderId, 0);
      } else if (targetStatus === 'ACCEPTED') {
        this.db.db
          .prepare('UPDATE orders SET status = ?, accepted_at = ?, updated_at = ? WHERE id = ?')
          .run('ACCEPTED', now, now, orderId);
      } else if (targetStatus === 'PICKED_UP') {
        etaSeconds = estimateEtaSeconds({
          status: 'PICKED_UP',
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
          surgeMultiplier: order.surge_multiplier,
        });
        this.db.db
          .prepare('UPDATE orders SET status = ?, picked_up_at = ?, eta_seconds = ?, updated_at = ? WHERE id = ?')
          .run('PICKED_UP', now, etaSeconds, now, orderId);
      } else if (targetStatus === 'DELIVERED') {
        this.closeAssignmentAndReleaseRiderInTx(orderId, 'DELIVERED', now);
        this.db.db
          .prepare('UPDATE orders SET status = ?, delivered_at = ?, eta_seconds = 0, updated_at = ? WHERE id = ?')
          .run('DELIVERED', now, now, orderId);
      } else if (targetStatus === 'CANCELLED') {
        this.dispatchQueue.cancelForOrderInTx(orderId);
        this.db.db
          .prepare(
            `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(now, orderId);
        this.closeAssignmentAndReleaseRiderInTx(orderId, 'CANCELLED', now);
        this.db.db
          .prepare('UPDATE orders SET status = ?, cancelled_at = ?, eta_seconds = NULL, updated_at = ? WHERE id = ?')
          .run('CANCELLED', now, now, orderId);
      }

      this.db.db
        .prepare(
          'INSERT INTO order_events (order_id, from_status, to_status, actor_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(orderId, order.status, targetStatus, actor.sub, 'STATUS_UPDATED', now);

      const updated = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as OrderRecord;

      return { order: updated, previousStatus: order.status, changed: true };
    });

    const riderLoc = outcome.order.rider_id
      ? await this.locationStore.getCurrent(outcome.order.rider_id)
      : null;

    let finalOrder = outcome.order;
    if (outcome.changed && riderLoc && (finalOrder.status === 'PICKED_UP' || finalOrder.status === 'READY')) {
      const refinedEta = estimateEtaSeconds({
        status: finalOrder.status,
        pickup: { lat: finalOrder.pickup_lat, lng: finalOrder.pickup_lng },
        delivery: { lat: finalOrder.delivery_lat, lng: finalOrder.delivery_lng },
        riderLocation: { lat: riderLoc.lat, lng: riderLoc.lng },
        riderSpeedMps: riderLoc.speedMps,
        surgeMultiplier: finalOrder.surge_multiplier,
      });
      if (refinedEta !== null) {
        this.db.db
          .prepare('UPDATE orders SET eta_seconds = ? WHERE id = ?')
          .run(refinedEta, orderId);
        finalOrder = { ...finalOrder, eta_seconds: refinedEta };
      }
    }

    const dto = this.toOrderDto(finalOrder, riderLoc);

    if (outcome.changed) {
      if (finalOrder.status === 'READY') {
        this.dispatchQueue.wake();
      }
      this.trackingHub.publish(orderId, 'status_updated', {
        order_id: orderId,
        previous_status: outcome.previousStatus,
        status: dto.status,
        rider_id: dto.rider_id,
        rider_location: dto.rider_location,
        eta_seconds: dto.eta_seconds,
        eta_at: dto.eta_at,
        timestamp: new Date().toISOString(),
      });
    }

    return dto;
  }

  public assertReadAccess(actor: AuthUser, order: OrderRecord): void {
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && order.customer_id === actor.sub) return;
    if (actor.role === 'restaurant' && order.restaurant_id === actor.sub) return;
    if (actor.role === 'rider') {
      if (order.rider_id === actor.sub) return;
      const hadAssignment = this.db.db
        .prepare('SELECT 1 FROM delivery_assignments WHERE order_id = ? AND rider_id = ? LIMIT 1')
        .get(order.id, actor.sub);
      if (hadAssignment) return;
    }
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  public computeCurrentSurgeMultiplier(): number {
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

  public toOrderDto(
    order: OrderRecord,
    riderLoc: { lat: number; lng: number; lastSeenAt: number } | null
  ): OrderDTO {
    let items: OrderItem[] = [];
    try {
      items = JSON.parse(order.items_json) as OrderItem[];
    } catch {
      items = [];
    }

    const etaAt =
      order.eta_seconds !== null && order.eta_seconds !== undefined
        ? new Date(Date.now() + order.eta_seconds * 1000).toISOString()
        : null;

    return {
      id: order.id,
      customer_id: order.customer_id,
      restaurant_id: order.restaurant_id,
      rider_id: order.rider_id,
      status: order.status,
      payment_status: order.payment_status,
      items,
      total: order.total,
      pickup_location: { lat: order.pickup_lat, lng: order.pickup_lng },
      delivery_location: { lat: order.delivery_lat, lng: order.delivery_lng },
      rider_location: riderLoc
        ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.lastSeenAt }
        : null,
      eta_seconds: order.eta_seconds,
      eta_at: etaAt,
      surge_multiplier: order.surge_multiplier,
      batch_id: order.batch_id,
      created_at: new Date(order.placed_at).toISOString(),
      updated_at: new Date(order.updated_at).toISOString(),
    };
  }

  private assertTransitionRole(
    current: OrderStatus,
    target: OrderStatus,
    role: AuthUser['role'],
    hasActiveAssignment: boolean
  ): void {
    if (role === 'admin') return;
    if (target === 'ACCEPTED' || target === 'READY') {
      if (role !== 'restaurant') {
        throw new AppError(403, 'FORBIDDEN', `Only restaurant or admin can transition order to ${target}`);
      }
      return;
    }
    if (target === 'PICKED_UP' || target === 'DELIVERED') {
      if (role !== 'rider' || !hasActiveAssignment) {
        throw new AppError(403, 'FORBIDDEN', `Only the assigned rider can transition order to ${target}`);
      }
      return;
    }
    if (target === 'CANCELLED') {
      if (role === 'customer' && current === 'PLACED') return;
      if (role === 'restaurant' && ['PLACED', 'ACCEPTED', 'READY'].includes(current)) return;
      throw new AppError(403, 'FORBIDDEN', `Role '${role}' cannot cancel an order in state ${current}`);
    }
  }

  private closeAssignmentAndReleaseRiderInTx(
    orderId: string,
    endStatus: 'DELIVERED' | 'CANCELLED',
    now: number
  ): void {
    const active = this.db.db
      .prepare('SELECT id, rider_id FROM delivery_assignments WHERE order_id = ? AND ended_at IS NULL')
      .get(orderId) as { id: string; rider_id: string } | undefined;

    if (!active) return;

    const info = this.db.db
      .prepare('UPDATE delivery_assignments SET status = ?, ended_at = ? WHERE id = ? AND ended_at IS NULL')
      .run(endStatus, now, active.id);

    if (info.changes === 1) {
      this.db.db
        .prepare(
          'UPDATE riders SET active_orders_count = MAX(0, active_orders_count - 1) WHERE id = ?'
        )
        .run(active.rider_id);
    }
  }

  private normalizeOrderInput(customerId: string, input: CreateOrderInput): {
    customer_id: string;
    restaurant_id: string;
    items: OrderItem[];
    total: number;
    delivery_location?: LatLng;
  } {
    let items: OrderItem[] = [];
    let computedTotal = 0;

    if (input.items && input.items.length > 0) {
      const hasExplicitTotal =
        input.total !== undefined && Number.isFinite(input.total) && input.total > 0;
      const missingAnyItemPrice = input.items.some(
        (i) => i.price === undefined && i.unit_price === undefined
      );

      for (const rawItem of input.items) {
        const name = (rawItem.name || rawItem.item_id || '').trim();
        const quantity = rawItem.quantity ?? rawItem.qty ?? 1;
        const unitPrice = rawItem.price ?? rawItem.unit_price;
        if (!name) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Each order item must have a non-empty name');
        }
        if (!Number.isInteger(quantity) || quantity <= 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Order item quantity must be a positive integer');
        }
        if (unitPrice === undefined) {
          if (!hasExplicitTotal) {
            throw new AppError(400, 'VALIDATION_ERROR', 'Order item price must be non-negative');
          }
          items.push({ item_id: rawItem.item_id, name, quantity, price: 0 });
          continue;
        }
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Order item price must be non-negative');
        }
        const intPrice = Math.round(unitPrice);
        computedTotal += intPrice * quantity;
        items.push({
          item_id: rawItem.item_id,
          name,
          quantity,
          price: intPrice,
        });
      }

      if (missingAnyItemPrice && hasExplicitTotal) {
        computedTotal = Math.round(input.total!);
      } else if (input.total !== undefined && Math.round(input.total) !== computedTotal) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Provided total does not match sum of item prices');
      }
    } else if (input.total !== undefined && Number.isFinite(input.total) && input.total > 0) {
      computedTotal = Math.round(input.total);
      items = [{ name: 'Order Combo', quantity: 1, price: computedTotal }];
    } else {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Order must include non-empty items or a positive total'
      );
    }

    if (computedTotal <= 0 || !Number.isSafeInteger(computedTotal)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Order total must be a positive safe integer');
    }

    return {
      customer_id: customerId,
      restaurant_id: input.restaurant_id,
      items,
      total: computedTotal,
      delivery_location: input.delivery_location
        ? {
            lat: Number(input.delivery_location.lat.toFixed(6)),
            lng: Number(input.delivery_location.lng.toFixed(6)),
          }
        : undefined,
    };
  }
}
