import { buildServer } from './server.js';

const PORT = Number.parseInt(process.env.PORT ?? '4000', 10);
const HOST = process.env.HOST ?? '0.0.0.0';

async function main(): Promise<void> {
  const app = await buildServer({ logger: true });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down CNW backend');
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: PORT, host: HOST });
}

main().catch((err) => {
  console.error('Failed to start CNW backend:', err);
  process.exit(1);
});
