import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'INVALID_TOKEN'
  | 'INVALID_SIGNATURE'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'PAYMENT_REQUIRED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OFFER_EXPIRED'
  | 'OFFER_ALREADY_TAKEN'
  | 'ORDER_ALREADY_ASSIGNED'
  | 'CAPACITY_EXCEEDED'
  | 'RATE_LIMITED'
  | 'BAD_REQUEST'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: unknown;

  constructor(statusCode: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export function formatErrorResponse(
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: unknown
) {
  const payload: {
    error: {
      code: ErrorCode;
      message: string;
      details?: unknown;
      request_id: string;
    };
  } = {
    error: {
      code,
      message,
      request_id: requestId,
    },
  };
  if (details !== undefined) {
    payload.error.details = details;
  }
  return payload;
}

export function errorMiddleware(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.requestId || 'unknown';

  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, requestId, err.details));
    return;
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((e) => ({
      path: e.path.join('.'),
      message: e.message,
      code: e.code,
    }));
    res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', requestId, details));
    return;
  }

  if (
    err instanceof SyntaxError &&
    typeof (err as unknown as { status?: number }).status === 'number' &&
    (err as unknown as { status: number }).status === 400
  ) {
    res
      .status(400)
      .json(formatErrorResponse('BAD_REQUEST', 'Malformed JSON payload', requestId));
    return;
  }

  console.error(`[${requestId}] Unhandled error:`, err);
  res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected internal error occurred', requestId));
}
