import fp from 'fastify-plugin';
import { env } from '../config/env.js';
import {
  PgBossCodeSyncQueue,
  PgBossDocumentIngestQueue,
  startPgBoss,
  type CodeSyncQueue,
  type DocumentIngestQueue,
  type JobsLogger,
} from '../modules/ingestion/queue.js';

declare module 'fastify' {
  interface FastifyInstance {
    ingestQueue: DocumentIngestQueue;
    codeSyncQueue: CodeSyncQueue;
  }
}

export interface JobsPluginOptions {
  queue?: DocumentIngestQueue;
  codeSyncQueue?: CodeSyncQueue;
}

export default fp<JobsPluginOptions>(
  async (app, opts) => {
    if (opts.queue && opts.codeSyncQueue) {
      app.decorate('ingestQueue', opts.queue);
      app.decorate('codeSyncQueue', opts.codeSyncQueue);
      return;
    }

    const boss = await startPgBoss(env.DATABASE_URL, app.log as unknown as JobsLogger);
    app.decorate('ingestQueue', opts.queue ?? new PgBossDocumentIngestQueue(boss));
    app.decorate('codeSyncQueue', opts.codeSyncQueue ?? new PgBossCodeSyncQueue(boss));
    app.addHook('onClose', async () => {
      await boss.stop({ graceful: false, close: true });
    });
  },
  { name: 'jobs' },
);
