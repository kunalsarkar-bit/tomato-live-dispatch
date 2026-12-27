import http from 'node:http';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppContext, createApp } from '../src/app.js';
import { payOrderViaWebhook, provisionActors, waitForCondition } from './helpers.js';

describe('M5, M7, OpenAPI & Rate Limiting: SSE Tracking, ETA, Grounded AI Support & Docs', () => {
  let ctx: AppContext | null = null;
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
  });

  it('streams SSE tracking updates with decreasing ETA as rider approaches', async () => {
    ctx = createApp({ databasePath: ':memory:' });
    ctx.startBackgroundWorkers();
    server = ctx.app.listen(0);
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const actors = await provisionActors(ctx, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    const restRow = ctx.db.db
      .prepare('SELECT lat, lng FROM restaurants WHERE id = ?')
      .get(rest.id) as { lat: number; lng: number };

    const createRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', 'sse-1')
      .send({
        restaurant_id: rest.id,
        total: 250,
        delivery_location: { lat: restRow.lat + 0.02, lng: restRow.lng },
      })
      .expect(201);
    const orderId = createRes.body.id as string;

    await payOrderViaWebhook(ctx, orderId, 250).then((r) => expect(r.status).toBe(200));
    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(200);

    // Open SSE stream
    const receivedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sseReq = http.get(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${cust.token}` },
    });

    let buffer = '';
    sseReq.on('response', (res) => {
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      res.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          if (frame.startsWith(':')) continue;
          const lines = frame.split('\n');
          const evtLine = lines.find((l) => l.startsWith('event: '));
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (evtLine && dataLine) {
            receivedEvents.push({
              event: evtLine.slice(7).trim(),
              data: JSON.parse(dataLine.slice(6)) as Record<string, unknown>,
            });
          }
        }
      });
    });

    await waitForCondition(() => receivedEvents.some((e) => e.event === 'snapshot'));

    // Mark READY -> accept -> PICKED_UP -> move rider closer -> DELIVERED
    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' })
      .expect(200);

    let offerId = '';
    expect(
      await waitForCondition(async () => {
        const res = await request(ctx!.app)
          .get(`/api/riders/${rider.id}/offers`)
          .set('Authorization', `Bearer ${rider.token}`);
        if (res.body.offers?.length > 0) {
          offerId = res.body.offers[0].offer_id;
          return true;
        }
        return false;
      })
    ).toBe(true);

    await request(ctx.app)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(200);

    await request(ctx.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' })
      .expect(200);

    await request(ctx.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: restRow.lat + 0.005, lng: restRow.lng, speed: 7 })
      .expect(200);

    await request(ctx.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: restRow.lat + 0.015, lng: restRow.lng, speed: 7 })
      .expect(200);

    expect(
      await waitForCondition(() => receivedEvents.filter((e) => e.event === 'location').length >= 2)
    ).toBe(true);

    sseReq.destroy();

    const locEvents = receivedEvents.filter((e) => e.event === 'location');
    const eta1 = locEvents[0].data.eta_seconds as number;
    const eta2 = locEvents[1].data.eta_seconds as number;
    expect(eta2).toBeLessThan(eta1);
    expect(receivedEvents.some((e) => e.event === 'rider_assigned')).toBe(true);
    expect(receivedEvents.some((e) => e.event === 'status_updated')).toBe(true);
  });

  it('answers AI support strictly from tool calls, classifies delays, and enforces rate limits', async () => {
    ctx = createApp({ databasePath: ':memory:', supportMaxPer30s: 3 });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, { riders: 0, restaurants: 1, customers: 2 });
    const [cust1, cust2] = actors.customers;
    const rest = actors.restaurants[0];

    const orderRes = await request(ctx.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'sup-1')
      .send({ restaurant_id: rest.id, total: 180 })
      .expect(201);
    const orderId = orderRes.body.id as string;

    // 1. "Where is my order?" grounded in real PLACED status
    const q1 = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ order_id: orderId, question: 'Where is my order?' })
      .expect(200);
    expect(q1.body.status).toBe('PLACED');
    expect(q1.body.grounded).toBe(true);
    expect(q1.body.answer).toContain('PLACED');
    expect(q1.body.tool_calls.some((t: { tool: string }) => t.tool === 'get_order_progress')).toBe(true);

    // 2. "Why is it late?" classifies AWAITING_PAYMENT
    const q2 = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ order_id: orderId, question: 'Why is my order late?' })
      .expect(200);
    expect(q2.body.delay_classification.reason_code).toBe('AWAITING_PAYMENT');
    expect(q2.body.delay_classification.is_delayed).toBe(true);

    // 3. Cross-customer probe returns 404 (never leaks status)
    const crossProbe = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(crossProbe.status).toBe(404);

    // 4. Rate limit kicks in on 4th request for cust1
    await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ order_id: orderId, question: 'Status?' })
      .expect(200);
    const limited = await request(ctx.app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ order_id: orderId, question: 'Status again?' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeTruthy();

    // 5. Admin delay diagnostics endpoint & OpenAPI /docs
    const adminToken = ctx.authService.signToken({ sub: 'admin_1', role: 'admin' });
    const adminDelay = await request(ctx.app)
      .get(`/api/admin/orders/${orderId}/delay`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminDelay.body.delay_classification.reason_code).toBe('AWAITING_PAYMENT');

    const openapiRes = await request(ctx.app).get('/openapi.json').expect(200);
    expect(openapiRes.body.openapi).toBe('3.0.3');
    expect(openapiRes.body.paths['/api/orders']).toBeTruthy();

    const docsRes = await request(ctx.app).get('/docs/').expect(200);
    expect(docsRes.text).toContain('swagger-ui');
  });
});
