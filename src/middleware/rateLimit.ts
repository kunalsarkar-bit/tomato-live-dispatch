import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/errors.js';

export interface RateLimitOptions {
  enabled: boolean;
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}

/**
 * Sliding-window rate limiter returning 429 RATE_LIMITED with Retry-After and X-RateLimit-* headers.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, number[]>();

  // Periodic cleanup of stale buckets
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, fresh);
      }
    }
  }, Math.max(5000, options.windowMs));
  cleanup.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!options.enabled || (options.skip && options.skip(req))) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - options.windowMs;
    const rawKey = options.keyGenerator
      ? options.keyGenerator(req)
      : req.user?.sub || req.ip || 'anonymous';
    const key = `${options.keyPrefix ?? 'rl'}:${rawKey}`;

    const timestamps = (buckets.get(key) ?? []).filter((t) => t > cutoff);
    const remaining = Math.max(0, options.maxRequests - timestamps.length);
    const resetSeconds = Math.ceil(options.windowMs / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining - 1)));
    res.setHeader('X-RateLimit-Reset', String(resetSeconds));

    if (timestamps.length >= options.maxRequests) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Remaining', '0');
      buckets.set(key, timestamps);
      next(
        new AppError(
          429,
          'RATE_LIMITED',
          `Rate limit exceeded. Retry after ${retryAfterSec} seconds.`
        )
      );
      return;
    }

    timestamps.push(now);
    buckets.set(key, timestamps);
    next();
  };
}
