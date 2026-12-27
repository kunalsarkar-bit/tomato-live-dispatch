import { Router } from 'express';
import { z } from 'zod';
import type { PaymentService } from '../services/paymentService.js';
import { AppError } from '../utils/errors.js';

const webhookSchema = z.object({
  id: z.string().trim().min(1).max(255),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.string().trim().min(1),
    amount: z.number().finite().positive(),
  }),
});

export function createPaymentRouter(paymentService: PaymentService): Router {
  const router = Router();

  router.post('/api/payments/webhook', (req, res, next) => {
    try {
      const signatureHeader = req.headers['x-signature'];
      const headerStr = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? ''), 'utf8');

      if (!req.rawBody && !req.body) {
        throw new AppError(400, 'BAD_REQUEST', 'Empty webhook payload');
      }

      const payload = webhookSchema.parse(req.body);
      const result = paymentService.processWebhook({
        signatureHeader: headerStr,
        rawBody,
        payload,
      });

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
