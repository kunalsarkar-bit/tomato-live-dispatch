import { Router } from 'express';
import { z } from 'zod';
import type { AuthService } from '../services/authService.js';
import type { DispatchService } from '../services/dispatchService.js';
import { AppError } from '../utils/errors.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed: z.number().min(0).max(100).optional(),
  heading: z.number().min(0).max(360).optional(),
});

export function createRiderRouter(
  authService: AuthService,
  dispatchService: DispatchService
): Router {
  const router = Router();

  const assertRiderOrAdmin = (user: { sub: string; role: string }, riderId: string) => {
    if (user.role === 'admin') return;
    if (user.role === 'rider' && user.sub === riderId) return;
    throw new AppError(403, 'FORBIDDEN', 'You cannot act on behalf of another rider');
  };

  router.post(
    '/api/riders/:id/location',
    authService.requireAuth,
    authService.requireRole('rider', 'admin'),
    async (req, res, next) => {
      try {
        const riderId = String(req.params.id);
        assertRiderOrAdmin(req.user!, riderId);
        const body = locationSchema.parse(req.body);
        const snapshot = await dispatchService.onRiderLocationUpdated(riderId, body);
        res.status(200).json({
          rider_id: snapshot.riderId,
          lat: snapshot.lat,
          lng: snapshot.lng,
          last_seen_at: new Date(snapshot.lastSeenAt).toISOString(),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/api/riders/:id/offers',
    authService.requireAuth,
    authService.requireRole('rider', 'admin'),
    (req, res, next) => {
      try {
        const riderId = String(req.params.id);
        assertRiderOrAdmin(req.user!, riderId);
        const offers = dispatchService.getRiderOffers(riderId);
        res.status(200).json({ offers });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/api/riders/:id/offers/:offerId/accept',
    authService.requireAuth,
    authService.requireRole('rider', 'admin'),
    async (req, res, next) => {
      try {
        const riderId = String(req.params.id);
        const offerId = String(req.params.offerId);
        assertRiderOrAdmin(req.user!, riderId);
        const result = await dispatchService.acceptOffer(riderId, offerId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/api/riders/:id/offers/:offerId/reject',
    authService.requireAuth,
    authService.requireRole('rider', 'admin'),
    (req, res, next) => {
      try {
        const riderId = String(req.params.id);
        const offerId = String(req.params.offerId);
        assertRiderOrAdmin(req.user!, riderId);
        const result = dispatchService.rejectOffer(riderId, offerId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
