import fp from 'fastify-plugin';
import { env } from '../config/env.js';
import {
  PgBossDocumentIngestQueue,
  startPgBoss,
  type DocumentIngestQueue,
  type JobsLogger,
} from '../modules/ingestion/queue.js';

declare module 'fastify' {
  interface FastifyInstance {
    ingestQueue: DocumentIngestQueue;
  }
}

export interface JobsPluginOptions {
  queue?: DocumentIngestQueue;
}

export default fp<JobsPluginOptions>(
  async (app, opts) => {
    if (opts.queue) {
      app.decorate('ingestQueue', opts.queue);
      return;
    }

    const boss = await startPgBoss(env.DATABASE_URL, app.log as unknown as JobsLogger);
    app.decorate('ingestQueue', new PgBossDocumentIngestQueue(boss));
    app.addHook('onClose', async () => {
      await boss.stop({ graceful: false, close: true });
    });
  },
  { name: 'jobs' },
);
