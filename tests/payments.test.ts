import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppContext, createApp } from '../src/app.js';
import { signWebhookPayload } from '../src/utils/crypto.js';
import { provisionActors } from './helpers.js';

describe('M6: Payment Webhook Signature, Replay Protection & Idempotency', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
  });

  it('verifies HMAC-SHA256 signature, rejects forged/replayed events, and deduplicates by event id', async () => {
    ctx = createApp({ databasePath: ':memory:', paymentWebhookSecret: 'whsec_aiopen_r2_test' });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, { riders: 0, restaurants: 1, customers: 1 });
    const orderRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', 'pay-test-1')
      .send({ restaurant_id: actors.restaurants[0].id, total: 420 });
    const orderId = orderRes.body.id;

    const eventPayload = {
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 420 },
    };
    const rawBody = JSON.stringify(eventPayload);
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Forged signature rejected
    const forgedRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${nowSec},v1=${'a'.repeat(64)}`)
      .send(rawBody);
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error.code).toBe('INVALID_SIGNATURE');

    // 2. Old timestamp replay (> 300s) rejected
    const staleTs = nowSec - 600;
    const staleSig = signWebhookPayload('whsec_aiopen_r2_test', staleTs, rawBody);
    const staleRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', staleSig)
      .send(rawBody);
    expect(staleRes.status).toBe(401);
    expect(staleRes.body.error.code).toBe('INVALID_SIGNATURE');

    // 3. Valid signature succeeds
    const validSig = signWebhookPayload('whsec_aiopen_r2_test', nowSec, rawBody);
    const okRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(rawBody);
    expect(okRes.status).toBe(200);
    expect(okRes.body.duplicate).toBe(false);
    expect(okRes.body.payment_status).toBe('SUCCEEDED');

    // 4. Replayed identical event id is idempotent 200
    const dupRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(rawBody);
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.duplicate).toBe(true);

    // 5. Same event id with tampered amount conflicts
    const tamperedRaw = JSON.stringify({
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 999 },
    });
    const tamperedSig = signWebhookPayload('whsec_aiopen_r2_test', nowSec, tamperedRaw);
    const conflictRes = await request(ctx.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', tamperedSig)
      .send(tamperedRaw);
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
