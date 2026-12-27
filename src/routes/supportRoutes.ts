import { Router } from 'express';
import { z } from 'zod';
import { createRateLimiter } from '../middleware/rateLimit.js';
import type { AuthService } from '../services/authService.js';
import type { SupportService } from '../services/supportService.js';

import { AppError } from '../utils/errors.js';

const supportAskSchema = z
  .object({
    order_id: z.string().trim().min(1).optional(),
    orderId: z.string().trim().min(1).optional(),
    question: z.string().trim().min(1).max(500).optional(),
    message: z.string().trim().min(1).max(500).optional(),
    query: z.string().trim().min(1).max(500).optional(),
  })
  .transform((data) => {
    const q = data.question ?? data.message ?? data.query;
    const inlineOrderMatch = q?.match(/\b(ord_[a-f0-9]{8,})\b/i)?.[1];
    const orderId = data.order_id ?? data.orderId ?? inlineOrderMatch;
    if (!q) {
      throw new AppError(400, 'VALIDATION_ERROR', 'question is required');
    }
    if (!orderId) {
      throw new AppError(400, 'VALIDATION_ERROR', 'order_id is required');
    }
    return { order_id: orderId, question: q };
  });

export function createSupportRouter(
  authService: AuthService,
  supportService: SupportService,
  options?: { rateLimitEnabled?: boolean; supportMaxPer30s?: number }
): Router {
  const router = Router();

  const supportLimiter = createRateLimiter({
    enabled: options?.rateLimitEnabled ?? true,
    windowMs: 30_000,
    maxRequests: options?.supportMaxPer30s ?? 15,
    keyPrefix: 'support',
    keyGenerator: (req) => req.user?.sub || req.ip || 'anon',
  });

  router.post(
    '/api/support/ask',
    authService.requireAuth,
    supportLimiter,
    async (req, res, next) => {
      try {
        const body = supportAskSchema.parse(req.body);
        const result = await supportService.ask({
          actor: req.user!,
          orderId: body.order_id,
          question: body.question,
        });
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Support-Router', result.router_source);
        res.setHeader('X-Support-Tool', result.selected_tool);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/api/admin/orders/:id/delay',
    authService.requireAuth,
    authService.requireRole('admin'),
    async (req, res, next) => {
      try {
        const result = await supportService.diagnoseForAdmin(String(req.params.id));
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
