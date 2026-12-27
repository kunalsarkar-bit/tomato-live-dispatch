import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/database.js';
import type { TrackingHub } from '../realtime/trackingHub.js';
import type { OrderRecord } from '../types.js';
import { sha256Hex, verifyWebhookSignature } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export class PaymentService {
  public static readonly PROVIDER = 'mock-pay';

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly trackingHub: TrackingHub
  ) {}

  public processWebhook(params: {
    signatureHeader: string | undefined;
    rawBody: Buffer | string;
    payload: PaymentWebhookPayload;
  }): { received: true; duplicate: boolean; order_id: string; payment_status: string } {
    const verification = verifyWebhookSignature({
      secret: this.config.paymentWebhookSecret,
      headerValue: params.signatureHeader,
      rawBody: params.rawBody,
      toleranceSeconds: this.config.webhookToleranceSeconds,
    });

    if (!verification.valid) {
      throw new AppError(401, 'INVALID_SIGNATURE', verification.reason);
    }

    const { id: eventId, type, data } = params.payload;
    const payloadHash = sha256Hex(
      `${type}:${data.order_id}:${Math.round(data.amount)}`
    );

    const outcome = this.db.withTransaction(() => {
      const existing = this.db.db
        .prepare(
          'SELECT order_id, payload_hash FROM payment_events WHERE provider = ? AND event_id = ?'
        )
        .get(PaymentService.PROVIDER, eventId) as
        | { order_id: string; payload_hash: string }
        | undefined;

      if (existing) {
        if (existing.order_id !== data.order_id || existing.payload_hash !== payloadHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Webhook event ID was already processed with different payload details'
          );
        }
        const currentOrder = this.db.db
          .prepare('SELECT payment_status FROM orders WHERE id = ?')
          .get(existing.order_id) as { payment_status: string } | undefined;
        return {
          received: true as const,
          duplicate: true,
          order_id: existing.order_id,
          payment_status: currentOrder?.payment_status ?? 'SUCCEEDED',
        };
      }

      const order = this.db.db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(data.order_id) as OrderRecord | undefined;

      if (!order) {
        throw new AppError(404, 'NOT_FOUND', 'Order not found for payment event');
      }

      if (order.status === 'CANCELLED') {
        throw new AppError(409, 'ILLEGAL_TRANSITION', 'Cannot process payment for a cancelled order');
      }

      const roundedAmount = Math.round(data.amount);
      if (roundedAmount <= 0 || roundedAmount !== order.total) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `Payment amount (${roundedAmount}) does not match order total (${order.total})`
        );
      }

      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO payment_events (provider, event_id, order_id, event_type, amount, payload_hash, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          PaymentService.PROVIDER,
          eventId,
          order.id,
          type,
          roundedAmount,
          payloadHash,
          now
        );

      if (type === 'payment.succeeded') {
        if (order.payment_status !== 'SUCCEEDED') {
          this.db.db
            .prepare(
              `UPDATE orders
               SET payment_status = 'SUCCEEDED', paid_amount = ?, updated_at = ?
               WHERE id = ? AND payment_status IN ('PENDING', 'FAILED')`
            )
            .run(roundedAmount, now, order.id);

          this.db.db
            .prepare(
              'INSERT INTO order_events (order_id, from_status, to_status, actor_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            )
            .run(order.id, order.status, order.status, 'payment_webhook', 'PAYMENT_SUCCEEDED', now);
        }
        return {
          received: true as const,
          duplicate: false,
          order_id: order.id,
          payment_status: 'SUCCEEDED',
        };
      }

      if (type === 'payment.failed') {
        if (order.payment_status === 'PENDING') {
          this.db.db
            .prepare(`UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?`)
            .run(now, order.id);
        }
        return {
          received: true as const,
          duplicate: false,
          order_id: order.id,
          payment_status: order.payment_status === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED',
        };
      }

      throw new AppError(400, 'BAD_REQUEST', `Unsupported webhook event type: ${type}`);
    });

    if (!outcome.duplicate && outcome.payment_status === 'SUCCEEDED') {
      this.trackingHub.publish(outcome.order_id, 'payment_succeeded', {
        order_id: outcome.order_id,
        payment_status: 'SUCCEEDED',
        timestamp: new Date().toISOString(),
      });
    }

    return outcome;
  }
}
