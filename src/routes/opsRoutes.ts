import { Router } from 'express';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { ILocationStore } from '../location/locationStore.js';
import type { DispatchQueue } from '../queue/dispatchQueue.js';
import type { TrackingHub } from '../realtime/trackingHub.js';
import type { DispatchService } from '../services/dispatchService.js';

export function createOpsRouter(params: {
  db: AppDatabase;
  config: AppConfig;
  locationStore: ILocationStore;
  dispatchQueue: DispatchQueue;
  dispatchService: DispatchService;
  trackingHub: TrackingHub;
}): Router {
  const router = Router();
  const { db, config, locationStore, dispatchQueue, dispatchService, trackingHub } = params;

  router.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live',
      location_store: config.redisUrl ? 'redis' : 'memory',
      queue_pending: dispatchQueue.getPendingCount(),
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/api/ops/metrics', async (_req, res, next) => {
    try {
      const onlineRiders = await locationStore.countOnline();
      const waitingReady = (
        db.db
          .prepare(`SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL`)
          .get() as { cnt: number }
      ).cnt;
      const activeAssignments = (
        db.db
          .prepare(`SELECT COUNT(*) AS cnt FROM delivery_assignments WHERE ended_at IS NULL`)
          .get() as { cnt: number }
      ).cnt;
      const batchedOrders = (
        db.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM orders WHERE batch_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')`
          )
          .get() as { cnt: number }
      ).cnt;

      res.status(200).json({
        surge_multiplier: dispatchService.computeSurgeMultiplier(),
        online_riders: onlineRiders,
        waiting_ready_orders: waitingReady,
        active_assignments: activeAssignments,
        batched_orders: batchedOrders,
        pending_dispatch_jobs: dispatchQueue.getPendingCount(),
        active_sse_streams: trackingHub.activeSubscriberCount(),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
