import { env } from './config/env.js';
import { createDb } from './db/client.js';
import { createEmbeddingProvider } from './modules/ingestion/embedder.js';
import {
  DOCUMENT_INGEST_QUEUE,
  ingestQueueOptions,
  startPgBoss,
  type JobsLogger,
} from './modules/ingestion/queue.js';
import { processIngestJob, sweepStuckDocuments } from './modules/ingestion/service.js';

const logger: JobsLogger = {
  info: (obj, msg) => console.log(msg ?? 'info', obj),
  error: (obj, msg) => console.error(msg ?? 'error', obj),
};

async function main(): Promise<void> {
  const { db, client } = createDb();
  const boss = await startPgBoss(env.DATABASE_URL, logger);
  const embedder = createEmbeddingProvider(env);
  const retryLimit = ingestQueueOptions().retryLimit;

  await boss.work<{ documentId: string }>(
    DOCUMENT_INGEST_QUEUE,
    { batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) {
        await processIngestJob(
          { db, embedder, retryLimit, logger },
          { documentId: job.data.documentId, retryCount: job.retryCount },
        );
      }
    },
  );

  const sweepTimer = setInterval(() => {
    sweepStuckDocuments(db)
      .then((count) => {
        if (count > 0) logger.info({ count }, 'marked stuck documents as failed');
      })
      .catch((err: unknown) => logger.error({ err }, 'stuck document sweep failed'));
  }, 5 * 60 * 1000);

  logger.info({ queue: DOCUMENT_INGEST_QUEUE }, 'ingestion worker started');

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'worker shutting down');
    clearInterval(sweepTimer);
    await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
    await client.end({ timeout: 5 });
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
