import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppContext, createApp } from '../src/app.js';
import { payOrderViaWebhook, provisionActors } from './helpers.js';

describe('M1 & M2: Auth, RBAC, Validation, Idempotency & Order State Machine', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
  });

  it('provisions eval actors and enforces /api/me and /api/admin/me RBAC', async () => {
    ctx = createApp({ databasePath: ':memory:', enableEvalHooks: true });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    expect(actors.riders).toHaveLength(1);
    expect(actors.restaurants).toHaveLength(1);
    expect(actors.customers).toHaveLength(1);

    const meRes = await request(ctx.app)
      .get('/api/me')
      .set('Authorization', `Bearer ${actors.customers[0].token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.actor_id).toBe(actors.customers[0].id);
    expect(meRes.body.role).toBe('customer');

    const unauthRes = await request(ctx.app).get('/api/me');
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.error.code).toBe('UNAUTHORIZED');
    expect(unauthRes.body.error.request_id).toBeTruthy();

    const nonAdminRes = await request(ctx.app)
      .get('/api/admin/me')
      .set('Authorization', `Bearer ${actors.customers[0].token}`);
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.body.error.code).toBe('FORBIDDEN');

    const adminToken = ctx.authService.signToken({ sub: 'admin_1', role: 'admin', name: 'Ops Admin' });
    const adminRes = await request(ctx.app)
      .get('/api/admin/me')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.role).toBe('admin');
  });

  it('disables /api/eval/actors when enableEvalHooks is false', async () => {
    ctx = createApp({ databasePath: ':memory:', enableEvalHooks: false });
    ctx.startBackgroundWorkers();

    const res = await request(ctx.app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('enforces atomic order idempotency and rejects mismatched payloads', async () => {
    ctx = createApp({ databasePath: ':memory:' });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx);
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const missingKey = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', quantity: 2, price: 250 }],
      });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');

    const payload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Biryani', quantity: 2, price: 250 }],
      delivery_location: { lat: 12.975, lng: 77.599 },
    };

    // Concurrent burst with identical Idempotency-Key
    const concurrent = await Promise.all(
      Array.from({ length: 8 }).map(() =>
        request(ctx.app!)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', 'idem-burst-001')
          .send(payload)
      )
    );

    const ids = new Set(concurrent.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    for (const r of concurrent) {
      expect(r.status).toBe(201);
      expect(r.body.total).toBe(500);
      expect(r.body.status).toBe('PLACED');
    }

    const conflict = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-burst-001')
      .send({
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', quantity: 3, price: 250 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('enforces legal state machine transitions, payment prerequisite, and cancellation rules', async () => {
    ctx = createApp({ databasePath: ':memory:' });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, { riders: 1, restaurants: 1, customers: 2 });
    const customer = actors.customers[0];
    const otherCustomer = actors.customers[1];
    const restaurant = actors.restaurants[0];

    const createRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'sm-order-1')
      .send({ restaurant_id: restaurant.id, total: 350 });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;

    // Cross-customer access denied
    const probeRes = await request(ctx.app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${otherCustomer.token}`);
    expect(probeRes.status).toBe(403);

    // Cannot accept before payment succeeds
    const unpaidAccept = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Cannot skip PLACED -> READY
    const skipReady = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(skipReady.status).toBe(409);
    expect(skipReady.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Pay via webhook
    const payRes = await payOrderViaWebhook(ctx, orderId, 350);
    expect(payRes.status).toBe(200);

    // Now restaurant can ACCEPT -> READY
    const acceptRes = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');

    // Customer cannot cancel once ACCEPTED
    const custCancel = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'CANCELLED' });
    expect(custCancel.status).toBe(403);

    // Restaurant can cancel ACCEPTED
    const restCancel = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'CANCELLED' });
    expect(restCancel.status).toBe(200);
    expect(restCancel.body.status).toBe('CANCELLED');

    // Terminal state cannot transition
    const postCancel = await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(postCancel.status).toBe(409);
    expect(postCancel.body.error.code).toBe('ILLEGAL_TRANSITION');
  });
});
