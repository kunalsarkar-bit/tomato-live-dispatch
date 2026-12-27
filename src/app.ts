import cors from 'cors';
import express, { type Request } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { type AppConfig, loadConfig } from './config.js';
import { AppDatabase } from './db/database.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import {
  type ILocationStore,
  MemoryGeoLocationStore,
  RedisGeoLocationStore,
} from './location/locationStore.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { DispatchQueue } from './queue/dispatchQueue.js';
import { TrackingHub } from './realtime/trackingHub.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createEvalRouter } from './routes/evalRoutes.js';
import { createOpsRouter } from './routes/opsRoutes.js';
import { createOrderRouter } from './routes/orderRoutes.js';
import { createPaymentRouter } from './routes/paymentRoutes.js';
import { createRiderRouter } from './routes/riderRoutes.js';
import { createSupportRouter } from './routes/supportRoutes.js';
import { AuthService } from './services/authService.js';
import { DispatchService } from './services/dispatchService.js';
import { OrderService } from './services/orderService.js';
import { PaymentService } from './services/paymentService.js';
import { SupportService } from './services/supportService.js';
import { AppError, errorMiddleware } from './utils/errors.js';

export interface AppContext {
  app: express.Express;
  config: AppConfig;
  db: AppDatabase;
  locationStore: ILocationStore;
  dispatchQueue: DispatchQueue;
  trackingHub: TrackingHub;
  authService: AuthService;
  orderService: OrderService;
  paymentService: PaymentService;
  dispatchService: DispatchService;
  supportService: SupportService;
  startBackgroundWorkers: () => void;
  stop: () => Promise<void>;
}

export function createApp(
  configOverrides: Partial<AppConfig> & { supportMaxPer30s?: number } = {}
): AppContext {
  const { supportMaxPer30s, ...cfgOverrides } = configOverrides;
  const config = loadConfig(cfgOverrides);
  const db = new AppDatabase(config.databasePath);

  const locationStore: ILocationStore = config.redisUrl
    ? new RedisGeoLocationStore(
        config.redisUrl,
        db,
        config.riderSilentTimeoutMs,
        config.locationFlushIntervalMs
      )
    : new MemoryGeoLocationStore(
        db,
        config.riderSilentTimeoutMs,
        config.locationFlushIntervalMs
      );

  const trackingHub = new TrackingHub();
  const dispatchQueue = new DispatchQueue(db);

  const authService = new AuthService(db, config, locationStore);
  const orderService = new OrderService(db, dispatchQueue, locationStore, trackingHub);
  const paymentService = new PaymentService(db, config, trackingHub);
  const dispatchService = new DispatchService(
    db,
    config,
    dispatchQueue,
    locationStore,
    trackingHub
  );
  const supportService = new SupportService(db, config, locationStore);

  const app = express();
  app.disable('x-powered-by');
  app.use(requestIdMiddleware);
  app.use(cors());
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );

  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    })
  );

  // Global sliding-window rate limiter (exempts high-frequency location pings, eval hooks, health, docs)
  app.use(
    createRateLimiter({
      enabled: config.rateLimitEnabled,
      windowMs: config.rateLimitWindowMs,
      maxRequests: config.rateLimitMaxRequests,
      keyPrefix: 'global',
      skip: (req) =>
        req.path === '/health' ||
        req.path.startsWith('/docs') ||
        req.path === '/openapi.json' ||
        req.path.startsWith('/api/eval/') ||
        /^\/api\/riders\/[^/]+\/location$/.test(req.path),
    })
  );

  const openApiSpec = buildOpenApiSpec();
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(
    createOpsRouter({
      db,
      config,
      locationStore,
      dispatchQueue,
      dispatchService,
      trackingHub,
    })
  );
  app.use(createAuthRouter(authService));
  app.use(createEvalRouter(authService, config));
  app.use(createOrderRouter(authService, orderService, trackingHub));
  app.use(createRiderRouter(authService, dispatchService));
  app.use(createPaymentRouter(paymentService));
  app.use(
    createSupportRouter(authService, supportService, {
      rateLimitEnabled: config.rateLimitEnabled,
      supportMaxPer30s,
    })
  );

  app.use((req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));
  });

  app.use(errorMiddleware);

  const startBackgroundWorkers = () => {
    locationStore.start();
    dispatchService.start();
  };

  const stop = async () => {
    dispatchService.stop();
    trackingHub.closeAll();
    await locationStore.stop();
    db.close();
  };

  return {
    app,
    config,
    db,
    locationStore,
    dispatchQueue,
    trackingHub,
    authService,
    orderService,
    paymentService,
    dispatchService,
    supportService,
    startBackgroundWorkers,
    stop,
  };
}
