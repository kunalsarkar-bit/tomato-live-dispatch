import { Router } from 'express';
import { z } from 'zod';
import type { AuthService } from '../services/authService.js';

const registerSchema = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']),
  name: z.string().trim().min(1).max(120),
  email: z.string().email().optional(),
  password: z.string().min(6).max(128).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(authService: AuthService): Router {
  const router = Router();

  router.post('/api/auth/register', (req, res, next) => {
    try {
      const body = registerSchema.parse(req.body);
      const actor = authService.registerActor(body);
      res.status(201).json(actor);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/auth/login', (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const actor = authService.login(body.email, body.password);
      res.status(200).json(actor);
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/me', authService.requireAuth, (req, res) => {
    res.json({
      actor_id: req.user!.sub,
      role: req.user!.role,
      name: req.user!.name ?? null,
    });
  });

  router.get(
    '/api/admin/me',
    authService.requireAuth,
    authService.requireRole('admin'),
    (req, res) => {
      res.json({
        actor_id: req.user!.sub,
        role: req.user!.role,
        name: req.user!.name ?? null,
      });
    }
  );

  return router;
}
