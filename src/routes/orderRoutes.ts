import { Router } from 'express';
import { z } from 'zod';
import type { TrackingHub } from '../realtime/trackingHub.js';
import type { AuthService, JwtClaims } from '../services/authService.js';
import type { OrderService } from '../services/orderService.js';

const orderItemSchema = z.object({
  item_id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  quantity: z.number().int().positive().optional(),
  qty: z.number().int().positive().optional(),
  price: z.number().nonnegative().optional(),
  unit_price: z.number().nonnegative().optional(),
});

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().trim().min(1),
    items: z.array(orderItemSchema).min(1).optional(),
    total: z.number().positive().optional(),
    amount: z.number().positive().optional(),
    delivery_location: latLngSchema.optional(),
    dropoff: latLngSchema.optional(),
    destination: latLngSchema.optional(),
  })
  .transform((data) => ({
    restaurant_id: data.restaurant_id,
    items: data.items,
    total: data.total ?? data.amount,
    delivery_location: data.delivery_location ?? data.dropoff ?? data.destination,
  }));

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export function createOrderRouter(
  authService: AuthService,
  orderService: OrderService,
  trackingHub: TrackingHub
): Router {
  const router = Router();

  router.post(
    '/api/orders',
    authService.requireAuth,
    authService.requireRole('customer', 'admin'),
    async (req, res, next) => {
      try {
        const body = createOrderSchema.parse(req.body);
        const { order, statusCode, replayed } = await orderService.createOrder(
          req.user!,
          req.headers['idempotency-key'],
          body
        );
        if (replayed) {
          res.setHeader('X-Idempotent-Replayed', 'true');
        }
        res.status(statusCode).json(order);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/api/orders/:id', authService.requireAuth, async (req, res, next) => {
    try {
      const order = await orderService.getOrder(req.user!, String(req.params.id));
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/orders/:id/status', authService.requireAuth, async (req, res, next) => {
    try {
      const body = updateStatusSchema.parse(req.body);
      const updated = await orderService.updateStatus(
        req.user!,
        String(req.params.id),
        body.status
      );
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/orders/:id/track', authService.requireAuth, async (req, res, next) => {
    try {
      const order = await orderService.getOrder(req.user!, String(req.params.id));
      const claims = req.user as JwtClaims;
      const defaultMaxMs = 15 * 60 * 1000;
      const jwtRemainingMs = claims.exp
        ? Math.max(1000, claims.exp * 1000 - Date.now())
        : defaultMaxMs;

      const unsubscribe = trackingHub.subscribe({
        orderId: order.id,
        res,
        maxLifetimeMs: Math.min(defaultMaxMs, jwtRemainingMs),
        initialSnapshot: {
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          rider_location: order.rider_location,
          eta_seconds: order.eta_seconds,
          eta_at: order.eta_at,
          timestamp: new Date().toISOString(),
        },
      });

      req.on('close', () => {
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
