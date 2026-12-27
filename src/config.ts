import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export interface AppConfig {
  port: number;
  nodeEnv: string;
  jwtSecret: string;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  databasePath: string;
  redisUrl: string | undefined;
  riderSilentTimeoutMs: number;
  offerTimeoutMs: number;
  dispatchSearchRadiusMeters: number;
  dispatchMaxRadiusMeters: number;
  locationFlushIntervalMs: number;
  rateLimitEnabled: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  geminiApiKey: string | undefined;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = process.env;
  const parseIntEnv = (val: string | undefined, fallback: number): number => {
    if (!val) return fallback;
    const parsed = Number.parseInt(val, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  return {
    port: parseIntEnv(env.PORT, 3000),
    nodeEnv: env.NODE_ENV || 'development',
    jwtSecret: env.JWT_SECRET || 'tomato_live_dev_jwt_secret_2026',
    paymentWebhookSecret:
      env.PAYMENT_WEBHOOK_SECRET || env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: parseIntEnv(env.WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalHooks: env.ENABLE_EVAL_HOOKS !== 'false',
    databasePath: env.DATABASE_PATH || './data/tomato.db',
    redisUrl: env.REDIS_URL && env.REDIS_URL.trim() !== '' ? env.REDIS_URL.trim() : undefined,
    riderSilentTimeoutMs: parseIntEnv(env.RIDER_SILENT_TIMEOUT_MS, 60_000),
    offerTimeoutMs: parseIntEnv(env.OFFER_TIMEOUT_MS, 30_000),
    dispatchSearchRadiusMeters: parseIntEnv(env.DISPATCH_SEARCH_RADIUS_METERS, 5_000),
    dispatchMaxRadiusMeters: parseIntEnv(env.DISPATCH_MAX_RADIUS_METERS, 25_000),
    locationFlushIntervalMs: parseIntEnv(env.LOCATION_FLUSH_INTERVAL_MS, 2_000),
    rateLimitEnabled: env.RATE_LIMIT_ENABLED !== 'false',
    rateLimitWindowMs: parseIntEnv(env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitMaxRequests: parseIntEnv(env.RATE_LIMIT_MAX_REQUESTS, 300),
    geminiApiKey: env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim() !== '' ? env.GEMINI_API_KEY.trim() : undefined,
    ...overrides,
  };
}
