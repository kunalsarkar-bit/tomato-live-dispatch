import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { AuthService } from '../services/authService.js';
import { AppError } from '../utils/errors.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export function createEvalRouter(authService: AuthService, config: AppConfig): Router {
  const router = Router();

  router.post('/api/eval/actors', async (req, res, next) => {
    try {
      if (!config.enableEvalHooks) {
        throw new AppError(404, 'NOT_FOUND', 'Evaluation hooks are disabled');
      }
      const body = evalActorsSchema.parse(req.body);
      const actors = await authService.provisionEvalActors({
        riders: body.riders,
        restaurants: body.restaurants,
        customers: body.customers,
        near: body.near,
        riderCapacity: body.rider_capacity,
      });
      res.status(200).json(actors);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
