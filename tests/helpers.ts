import request from 'supertest';
import type { AppContext } from '../src/app.js';
import { signWebhookPayload } from '../src/utils/crypto.js';

export async function provisionActors(
  ctx: AppContext,
  opts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  } = {}
) {
  const res = await request(ctx.app)
    .post('/api/eval/actors')
    .send({
      riders: opts.riders ?? 2,
      restaurants: opts.restaurants ?? 1,
      customers: opts.customers ?? 1,
      near: opts.near ?? { lat: 12.9716, lng: 77.5946 },
      rider_capacity: opts.rider_capacity ?? 2,
    });
  if (res.status !== 200) {
    throw new Error(`Failed to provision actors: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}

export async function payOrderViaWebhook(
  ctx: AppContext,
  orderId: string,
  amount: number,
  eventId = `evt_${Math.random().toString(36).slice(2, 12)}`
) {
  const bodyObj = {
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  };
  const rawBody = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const sig = signWebhookPayload(ctx.config.paymentWebhookSecret, ts, rawBody);

  return request(ctx.app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sig)
    .send(rawBody);
}

export async function waitForCondition(
  fn: () => Promise<boolean> | boolean,
  timeoutMs = 3000,
  intervalMs = 25
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}
