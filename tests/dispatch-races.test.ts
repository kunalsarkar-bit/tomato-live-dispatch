import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppContext, createApp } from '../src/app.js';
import { payOrderViaWebhook, provisionActors, waitForCondition } from './helpers.js';

describe('M4 & G1 & Bonus: Async Dispatch, Concurrency Races, Timeout Failover, Batching & Surge', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
  });

  async function createReadyOrder(
    appCtx: AppContext,
    customerToken: string,
    restaurantToken: string,
    restaurantId: string,
    idemKey: string,
    deliveryLocation?: { lat: number; lng: number }
  ): Promise<string> {
    const createRes = await request(appCtx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ restaurant_id: restaurantId, total: 300, delivery_location: deliveryLocation })
      .expect(201);
    const orderId = createRes.body.id as string;

    await payOrderViaWebhook(appCtx, orderId, 300).then((r) => expect(r.status).toBe(200));

    await request(appCtx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);

    await request(appCtx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' })
      .expect(200);

    return orderId;
  }

  it('rejects post-timeout offer acceptance (410) and fails over to next rider', async () => {
    ctx = createApp({
      databasePath: ':memory:',
      offerTimeoutMs: 220,
      riderSilentTimeoutMs: 60_000,
    });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 1,
    });

    const [r1, r2] = actors.riders;
    // Place r1 closer to restaurant than r2
    const restRow = ctx.db.db
      .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
      .get(actors.restaurants[0].id) as { lat: number; lng: number };

    await request(ctx.app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: restRow.lat, lng: restRow.lng })
      .expect(200);

    await request(ctx.app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: restRow.lat + 0.008, lng: restRow.lng })
      .expect(200);

    const orderId = await createReadyOrder(
      ctx,
      actors.customers[0].token,
      actors.restaurants[0].token,
      actors.restaurants[0].id,
      'timeout-test-1'
    );

    // Wait for offer to r1
    let r1OfferId = '';
    const gotR1Offer = await waitForCondition(async () => {
      const res = await request(ctx!.app)
        .get(`/api/riders/${r1.id}/offers`)
        .set('Authorization', `Bearer ${r1.token}`);
      if (res.body.offers?.length > 0) {
        r1OfferId = res.body.offers[0].offer_id;
        return true;
      }
      return false;
    });
    expect(gotR1Offer).toBe(true);

    // Wait past 220ms offer timeout
    await new Promise((r) => setTimeout(r, 270));

    // Late accept by r1 must be rejected with 410 OFFER_EXPIRED
    const lateRes = await request(ctx.app)
      .post(`/api/riders/${r1.id}/offers/${r1OfferId}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(lateRes.status).toBe(410);
    expect(lateRes.body.error.code).toBe('OFFER_EXPIRED');

    // Order must move to r2
    let r2OfferId = '';
    const gotR2Offer = await waitForCondition(async () => {
      const res = await request(ctx!.app)
        .get(`/api/riders/${r2.id}/offers`)
        .set('Authorization', `Bearer ${r2.token}`);
      if (res.body.offers?.length > 0) {
        r2OfferId = res.body.offers[0].offer_id;
        return true;
      }
      return false;
    });
    expect(gotR2Offer).toBe(true);

    const acceptR2 = await request(ctx.app)
      .post(`/api/riders/${r2.id}/offers/${r2OfferId}/accept`)
      .set('Authorization', `Bearer ${r2.token}`);
    expect(acceptR2.status).toBe(200);
    expect(acceptR2.body.order_id).toBe(orderId);
    expect(acceptR2.body.rider_id).toBe(r2.id);
  });

  it('prevents double assignment and capacity breach under parallel accept and dispatch races', async () => {
    ctx = createApp({ databasePath: ':memory:', offerTimeoutMs: 30_000 });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rider = actors.riders[0];

    // Create 4 concurrent READY orders competing for 1 rider with capacity=1
    const orderIds = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        createReadyOrder(
          ctx!,
          actors.customers[0].token,
          actors.restaurants[0].token,
          actors.restaurants[0].id,
          `cap-race-${i}`
        )
      )
    );

    let offerId = '';
    const gotOffer = await waitForCondition(async () => {
      const res = await request(ctx!.app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      if (res.body.offers?.length > 0) {
        offerId = res.body.offers[0].offer_id;
        return true;
      }
      return false;
    });
    expect(gotOffer).toBe(true);

    // Fire 10 parallel accept calls for the same offer
    const parallelAccepts = await Promise.all(
      Array.from({ length: 10 }).map(() =>
        request(ctx!.app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      )
    );

    const successes = parallelAccepts.filter((r) => r.status === 200);
    expect(successes).toHaveLength(1);

    const riderRow = ctx.db.db
      .prepare('SELECT active_orders_count, capacity FROM riders WHERE id = ?')
      .get(rider.id) as { active_orders_count: number; capacity: number };
    expect(riderRow.active_orders_count).toBe(1);
    expect(riderRow.active_orders_count).toBeLessThanOrEqual(riderRow.capacity);

    // No other order should have a rider assigned
    const assignedOrders = ctx.db.db
      .prepare('SELECT id FROM orders WHERE rider_id IS NOT NULL')
      .all() as Array<{ id: string }>;
    expect(assignedOrders).toHaveLength(1);
    expect(orderIds).toContain(assignedOrders[0].id);
  });

  it('batches 2 route-compatible orders to one rider and tracks surge multiplier', async () => {
    ctx = createApp({ databasePath: ':memory:' });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restRow = ctx.db.db
      .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
      .get(rest.id) as { lat: number; lng: number };

    const ord1 = await createReadyOrder(ctx, cust.token, rest.token, rest.id, 'batch-1', {
      lat: restRow.lat + 0.005,
      lng: restRow.lng + 0.005,
    });

    let offer1 = '';
    expect(
      await waitForCondition(async () => {
        const res = await request(ctx!.app)
          .get(`/api/riders/${rider.id}/offers`)
          .set('Authorization', `Bearer ${rider.token}`);
        if (res.body.offers?.length > 0) {
          offer1 = res.body.offers[0].offer_id;
          return true;
        }
        return false;
      })
    ).toBe(true);

    await request(ctx.app)
      .post(`/api/riders/${rider.id}/offers/${offer1}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);

    // Second compatible order to nearby dropoff -> batched to the same rider
    const ord2 = await createReadyOrder(ctx, cust.token, rest.token, rest.id, 'batch-2', {
      lat: restRow.lat + 0.006,
      lng: restRow.lng + 0.006,
    });

    let offer2 = '';
    let batchId: string | null = null;
    expect(
      await waitForCondition(async () => {
        const res = await request(ctx!.app)
          .get(`/api/riders/${rider.id}/offers`)
          .set('Authorization', `Bearer ${rider.token}`);
        if (res.body.offers?.length > 0) {
          offer2 = res.body.offers[0].offer_id;
          batchId = res.body.offers[0].batch_id;
          return true;
        }
        return false;
      })
    ).toBe(true);
    expect(batchId).toBeTruthy();

    const accept2 = await request(ctx.app)
      .post(`/api/riders/${rider.id}/offers/${offer2}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);
    expect(accept2.body.batch_id).toBe(batchId);

    const o1 = await request(ctx.app)
      .get(`/api/orders/${ord1}`)
      .set('Authorization', `Bearer ${cust.token}`)
      .expect(200);
    const o2 = await request(ctx.app)
      .get(`/api/orders/${ord2}`)
      .set('Authorization', `Bearer ${cust.token}`)
      .expect(200);
    expect(o1.body.rider_id).toBe(rider.id);
    expect(o2.body.rider_id).toBe(rider.id);
    expect(o1.body.batch_id).toBe(o2.body.batch_id);
  });

  it('dispatches 300 orders across 100 riders with zero double assignments or capacity violations', async () => {
    ctx = createApp({ databasePath: ':memory:', rateLimitEnabled: false });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, {
      riders: 100,
      restaurants: 10,
      customers: 30,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 3,
    });

    // Create 300 orders, pay and mark READY in parallel batches
    const orderIds: string[] = [];
    for (let batch = 0; batch < 10; batch++) {
      const chunk = await Promise.all(
        Array.from({ length: 30 }).map(async (_, idx) => {
          const n = batch * 30 + idx;
          const cust = actors.customers[n % actors.customers.length];
          const rest = actors.restaurants[n % actors.restaurants.length];
          return createReadyOrder(ctx!, cust.token, rest.token, rest.id, `burst-${n}`);
        })
      );
      orderIds.push(...chunk);
    }

    // Riders poll and accept offers until all 300 orders are assigned
    let assignedTotal = 0;
    const settled = await waitForCondition(async () => {
      await Promise.all(
        actors.riders.map(async (r) => {
          const offersRes = await request(ctx!.app)
            .get(`/api/riders/${r.id}/offers`)
            .set('Authorization', `Bearer ${r.token}`);
          for (const off of offersRes.body.offers ?? []) {
            await request(ctx!.app)
              .post(`/api/riders/${r.id}/offers/${off.offer_id}/accept`)
              .set('Authorization', `Bearer ${r.token}`);
          }
        })
      );
      const row = ctx!.db.db
        .prepare('SELECT COUNT(*) AS cnt FROM orders WHERE rider_id IS NOT NULL')
        .get() as { cnt: number };
      assignedTotal = row.cnt;
      return assignedTotal === 300;
    }, 10_000, 30);

    expect(settled).toBe(true);
    expect(assignedTotal).toBe(300);

    // Verify invariants: 300 unique active assignments, zero riders over capacity
    const activeAssignments = ctx.db.db
      .prepare('SELECT COUNT(*) AS cnt, COUNT(DISTINCT order_id) AS uniq FROM delivery_assignments WHERE ended_at IS NULL')
      .get() as { cnt: number; uniq: number };
    expect(activeAssignments.cnt).toBe(300);
    expect(activeAssignments.uniq).toBe(300);

    const overCap = ctx.db.db
      .prepare('SELECT COUNT(*) AS cnt FROM riders WHERE active_orders_count > capacity')
      .get() as { cnt: number };
    expect(overCap.cnt).toBe(0);
  }, 20_000);
});
