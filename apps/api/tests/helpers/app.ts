import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions } from '../../src/app.js';
import type { DocumentIngestQueue } from '../../src/modules/ingestion/queue.js';

export interface RecordingQueue extends DocumentIngestQueue {
  enqueued: string[];
}

export function createRecordingQueue(): RecordingQueue {
  const enqueued: string[] = [];
  return {
    enqueued,
    async enqueue(documentId: string) {
      enqueued.push(documentId);
    },
  };
}

export async function createTestApp(
  options: { jobQueue?: DocumentIngestQueue } & Omit<BuildAppOptions, 'logger' | 'jobQueue'> = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    ...options,
    logger: false,
    jobQueue: options.jobQueue ?? createRecordingQueue(),
  });
  await app.ready();
  return app;
}

export async function resetDatabase(app: FastifyInstance): Promise<void> {
  await app.db.execute(
    sql`TRUNCATE TABLE citations, messages, conversations, chunks, documents, knowledge_bases, users RESTART IDENTITY CASCADE`,
  );
}
