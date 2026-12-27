import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppContext, createApp } from '../src/app.js';
import { provisionActors } from './helpers.js';

describe('M3: Rider Location Store, Nearest-Rider Query & 60s Offline Detection', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
  });

  it('ingests pings, finds nearest riders, and marks silent riders offline after timeout', async () => {
    ctx = createApp({
      databasePath: ':memory:',
      riderSilentTimeoutMs: 180,
      locationFlushIntervalMs: 50,
    });
    ctx.startBackgroundWorkers();

    const actors = await provisionActors(ctx, {
      riders: 2,
      restaurants: 0,
      customers: 0,
      near: { lat: 12.9716, lng: 77.5946 },
    });

    const [r1, r2] = actors.riders;

    // Position r1 very close to origin, r2 ~1.1km north
    await request(ctx.app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.9717, lng: 77.5946, speed: 7.5 })
      .expect(200);

    await request(ctx.app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 12.9816, lng: 77.5946, speed: 6.0 })
      .expect(200);

    // Cross-rider location update is forbidden
    const crossRes = await request(ctx.app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.97, lng: 77.59 });
    expect(crossRes.status).toBe(403);

    const nearest = await ctx.locationStore.findNearest(12.9716, 77.5946, 5000);
    expect(nearest.length).toBe(2);
    expect(nearest[0].riderId).toBe(r1.id);
    expect(nearest[1].riderId).toBe(r2.id);

    // Wait past silent timeout while only r2 pings
    await new Promise((r) => setTimeout(r, 110));
    await request(ctx.app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 12.9816, lng: 77.5946 })
      .expect(200);

    await new Promise((r) => setTimeout(r, 110));
    await ctx.locationStore.sweepStale();

    const afterSilence = await ctx.locationStore.findNearest(12.9716, 77.5946, 5000);
    expect(afterSilence.map((c) => c.riderId)).toEqual([r2.id]);
    expect(await ctx.locationStore.getCurrent(r1.id)).toBeNull();
  });
});
