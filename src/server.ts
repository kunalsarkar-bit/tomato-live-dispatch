import { createApp } from './app.js';

const ctx = createApp();
ctx.startBackgroundWorkers();

const server = ctx.app.listen(ctx.config.port, () => {
  console.log(
    `Tomato Live backend listening on http://localhost:${ctx.config.port} (docs: /docs, evalHooks=${ctx.config.enableEvalHooks})`
  );
});

const shutdown = async (signal: string) => {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await ctx.stop();
    process.exit(0);
  });
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
