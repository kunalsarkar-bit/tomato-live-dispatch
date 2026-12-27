import type { Response } from 'express';

export interface TrackingSubscriber {
  id: string;
  orderId: string;
  res: Response;
  heartbeatTimer: NodeJS.Timeout;
  maxLifetimeTimer: NodeJS.Timeout;
}

export class TrackingHub {
  private readonly subscribers = new Map<string, Set<TrackingSubscriber>>();
  private seq = 0;

  public subscribe(params: {
    orderId: string;
    res: Response;
    initialSnapshot: Record<string, unknown>;
    maxLifetimeMs?: number;
  }): () => void {
    const { orderId, res, initialSnapshot, maxLifetimeMs = 15 * 60 * 1000 } = params;

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const subId = `sub_${++this.seq}`;
    const cleanup = () => {
      const bucket = this.subscribers.get(orderId);
      if (bucket) {
        bucket.delete(sub);
        if (bucket.size === 0) {
          this.subscribers.delete(orderId);
        }
      }
      clearInterval(heartbeatTimer);
      clearTimeout(maxLifetimeTimer);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };

    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded) {
        cleanup();
        return;
      }
      try {
        res.write(`: keep-alive ${new Date().toISOString()}\n\n`);
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeatTimer.unref();

    const maxLifetimeTimer = setTimeout(() => {
      if (!res.writableEnded) {
        try {
          this.writeEvent(res, 'stream_timeout', {
            order_id: orderId,
            reason: 'Stream reached maximum lifetime; reconnect to continue.',
          });
        } catch {
          // ignore
        }
      }
      cleanup();
    }, maxLifetimeMs);
    maxLifetimeTimer.unref();

    const sub: TrackingSubscriber = {
      id: subId,
      orderId,
      res,
      heartbeatTimer,
      maxLifetimeTimer,
    };

    if (!this.subscribers.has(orderId)) {
      this.subscribers.set(orderId, new Set());
    }
    this.subscribers.get(orderId)!.add(sub);

    this.writeEvent(res, 'snapshot', initialSnapshot);
    return cleanup;
  }

  public publish(orderId: string, event: string, payload: Record<string, unknown>): void {
    const bucket = this.subscribers.get(orderId);
    if (!bucket || bucket.size === 0) return;

    for (const sub of Array.from(bucket)) {
      if (sub.res.writableEnded) {
        bucket.delete(sub);
        clearInterval(sub.heartbeatTimer);
        clearTimeout(sub.maxLifetimeTimer);
        continue;
      }
      try {
        this.writeEvent(sub.res, event, payload);
      } catch {
        bucket.delete(sub);
        clearInterval(sub.heartbeatTimer);
        clearTimeout(sub.maxLifetimeTimer);
      }
    }

    if (bucket.size === 0) {
      this.subscribers.delete(orderId);
    }
  }

  public activeSubscriberCount(orderId?: string): number {
    if (orderId) {
      return this.subscribers.get(orderId)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.subscribers.values()) {
      total += bucket.size;
    }
    return total;
  }

  public closeAll(): void {
    for (const bucket of this.subscribers.values()) {
      for (const sub of bucket) {
        clearInterval(sub.heartbeatTimer);
        clearTimeout(sub.maxLifetimeTimer);
        if (!sub.res.writableEnded) {
          try {
            sub.res.end();
          } catch {
            // ignore
          }
        }
      }
    }
    this.subscribers.clear();
  }

  private writeEvent(res: Response, event: string, payload: Record<string, unknown>): void {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}
