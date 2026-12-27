import http from 'node:http';
import { createApp } from '../src/app.js';
import { signWebhookPayload } from '../src/utils/crypto.js';

interface CliArgs {
  url?: string;
  riders: number;
  orders: number;
  restaurants: number;
  customers: number;
  capacity: number;
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const getNum = (name: string, fallback: number): number => {
    const match = args.find((a) => a.startsWith(`--${name}=`));
    if (!match) return fallback;
    const val = Number.parseInt(match.split('=')[1] ?? '', 10);
    return Number.isFinite(val) && val > 0 ? val : fallback;
  };
  const urlArg = args.find((a) => a.startsWith('--url='))?.split('=')[1];
  return {
    url: urlArg,
    riders: getNum('riders', 100),
    orders: getNum('orders', 200),
    restaurants: getNum('restaurants', 15),
    customers: getNum('customers', 40),
    capacity: getNum('capacity', 2),
  };
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function main() {
  const cfg = parseArgs();
  let baseUrl = cfg.url;
  let embeddedServer: http.Server | null = null;
  let stopEmbedded: (() => Promise<void>) | null = null;

  if (!baseUrl) {
    const ctx = createApp({
      databasePath: ':memory:',
      enableEvalHooks: true,
      rateLimitEnabled: false,
    });
    ctx.startBackgroundWorkers();
    embeddedServer = ctx.app.listen(0);
    const addr = embeddedServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    stopEmbedded = async () => {
      await new Promise<void>((r) => embeddedServer!.close(() => r()));
      await ctx.stop();
    };
    console.log(`[Simulator] Started embedded Tomato Live server at ${baseUrl}`);
  } else {
    console.log(`[Simulator] Targeting ${baseUrl}`);
  }

  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const startedAt = Date.now();

  try {
    console.log(
      `[Simulator] Provisioning ${cfg.riders} riders (capacity=${cfg.capacity}), ${cfg.restaurants} restaurants, ${cfg.customers} customers...`
    );

    const actorsRes = await apiJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>(baseUrl, 'POST', '/api/eval/actors', {
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: cfg.capacity,
    });

    if (actorsRes.status !== 200) {
      throw new Error(`Failed to provision actors: ${actorsRes.status}`);
    }

    const { riders, restaurants, customers } = actorsRes.data;
    const riderPositions = riders.map((r) => ({
      ...r,
      lat: 12.9716 + (Math.random() - 0.5) * 0.02,
      lng: 77.5946 + (Math.random() - 0.5) * 0.02,
      activeOrderIds: new Set<string>(),
    }));

    // Track per-order lifecycle
    const orderRestMap = new Map<string, string>();
    const assignedByOrder = new Map<string, string>();
    let doubleAssignments = 0;
    let deliveredCount = 0;

    // 1. Place, pay, accept, and mark READY all N orders in controlled waves
    console.log(`[Simulator] Creating & marking READY ${cfg.orders} orders...`);
    const orderIds: string[] = [];
    const waveSize = 25;

    for (let offset = 0; offset < cfg.orders; offset += waveSize) {
      const batchCount = Math.min(waveSize, cfg.orders - offset);
      const wave = await Promise.all(
        Array.from({ length: batchCount }).map(async (_, idx) => {
          const i = offset + idx;
          const cust = customers[i % customers.length];
          const rest = restaurants[i % restaurants.length];
          const total = 200 + (i % 5) * 50;

          const create = await apiJson<{ id: string; total: number }>(
            baseUrl!,
            'POST',
            '/api/orders',
            {
              restaurant_id: rest.id,
              items: [{ name: `Dish #${i + 1}`, quantity: 1, price: total }],
            },
            {
              Authorization: `Bearer ${cust.token}`,
              'Idempotency-Key': `sim-${startedAt}-${i}`,
            }
          );
          if (create.status !== 201) {
            throw new Error(`Order creation failed: ${create.status} ${JSON.stringify(create.data)}`);
          }
          const orderId = create.data.id;
          orderRestMap.set(orderId, rest.token);

          const payBody = JSON.stringify({
            id: `sim_evt_${startedAt}_${i}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: create.data.total },
          });
          const sig = signWebhookPayload(webhookSecret, Math.floor(Date.now() / 1000), payBody);
          const pay = await apiJson(baseUrl!, 'POST', '/api/payments/webhook', payBody, {
            'X-Signature': sig,
          });
          if (pay.status !== 200) {
            throw new Error(`Payment webhook failed: ${pay.status}`);
          }

          await apiJson(
            baseUrl!,
            'POST',
            `/api/orders/${orderId}/status`,
            { status: 'ACCEPTED' },
            { Authorization: `Bearer ${rest.token}` }
          );
          await apiJson(
            baseUrl!,
            'POST',
            `/api/orders/${orderId}/status`,
            { status: 'READY' },
            { Authorization: `Bearer ${rest.token}` }
          );

          return orderId;
        })
      );
      orderIds.push(...wave);
    }

    // 2. Simulate moving riders pinging locations, polling offers, accepting, picking up & delivering
    console.log(`[Simulator] Simulating moving riders until all ${cfg.orders} orders deliver...`);
    const maxTicks = 120;
    let peakBatchCount = 0;
    let peakSurge = 1.0;

    for (let tick = 0; tick < maxTicks && deliveredCount < cfg.orders; tick++) {
      await Promise.all(
        riderPositions.map(async (r) => {
          // Move rider slightly and send location ping
          r.lat += (Math.random() - 0.5) * 0.0012;
          r.lng += (Math.random() - 0.5) * 0.0012;
          await apiJson(
            baseUrl!,
            'POST',
            `/api/riders/${r.id}/location`,
            { lat: r.lat, lng: r.lng, speed: 7.5 },
            { Authorization: `Bearer ${r.token}` }
          );

          // Progress existing active orders: READY -> PICKED_UP -> DELIVERED
          for (const activeOrderId of Array.from(r.activeOrderIds)) {
            const ord = await apiJson<{ status: string }>(
              baseUrl!,
              'GET',
              `/api/orders/${activeOrderId}`,
              undefined,
              { Authorization: `Bearer ${r.token}` }
            );
            if (ord.data.status === 'READY') {
              const p = await apiJson(
                baseUrl!,
                'POST',
                `/api/orders/${activeOrderId}/status`,
                { status: 'PICKED_UP' },
                { Authorization: `Bearer ${r.token}` }
              );
              if (p.status !== 200) throw new Error(`Pickup failed for ${activeOrderId}`);
            } else if (ord.data.status === 'PICKED_UP') {
              const d = await apiJson(
                baseUrl!,
                'POST',
                `/api/orders/${activeOrderId}/status`,
                { status: 'DELIVERED' },
                { Authorization: `Bearer ${r.token}` }
              );
              if (d.status !== 200) throw new Error(`Deliver failed for ${activeOrderId}`);
              r.activeOrderIds.delete(activeOrderId);
              deliveredCount++;
            }
          }

          // Poll and accept offers
          const offersRes = await apiJson<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(baseUrl!, 'GET', `/api/riders/${r.id}/offers`, undefined, {
            Authorization: `Bearer ${r.token}`,
          });

          for (const off of offersRes.data.offers ?? []) {
            const acc = await apiJson<{ order_id: string; rider_id: string }>(
              baseUrl!,
              'POST',
              `/api/riders/${r.id}/offers/${off.offer_id}/accept`,
              {},
              { Authorization: `Bearer ${r.token}` }
            );
            if (acc.status === 200) {
              const prev = assignedByOrder.get(off.order_id);
              if (prev && prev !== r.id) {
                doubleAssignments++;
              }
              assignedByOrder.set(off.order_id, r.id);
              r.activeOrderIds.add(off.order_id);
              if (r.activeOrderIds.size > r.capacity) {
                throw new Error(`Rider ${r.id} exceeded capacity ${r.capacity}`);
              }
            }
          }
        })
      );

      const metrics = await apiJson<{
        surge_multiplier: number;
        batched_orders: number;
      }>(baseUrl!, 'GET', '/api/ops/metrics');
      peakSurge = Math.max(peakSurge, metrics.data.surge_multiplier || 1.0);
      peakBatchCount = Math.max(peakBatchCount, metrics.data.batched_orders || 0);

      if (deliveredCount < cfg.orders) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log('\n=== Tomato Live Simulation Report ===');
    console.log(`Orders Created       : ${orderIds.length}`);
    console.log(`Orders Assigned      : ${assignedByOrder.size}`);
    console.log(`Orders Delivered     : ${deliveredCount}`);
    console.log(`Double Assignments   : ${doubleAssignments}`);
    console.log(`Peak Batched Orders  : ${peakBatchCount}`);
    console.log(`Peak Surge Multiplier: ${peakSurge}x`);
    console.log(`Total Elapsed Time   : ${elapsedSec}s`);

    if (doubleAssignments > 0 || deliveredCount !== cfg.orders) {
      process.exitCode = 1;
    }
  } finally {
    if (stopEmbedded) {
      await stopEmbedded();
    }
  }
}

main().catch((err) => {
  console.error('[Simulator] Fatal error:', err);
  process.exit(1);
});
