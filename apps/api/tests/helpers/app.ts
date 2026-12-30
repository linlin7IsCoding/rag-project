import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions } from '../../src/app.js';
import type { CodeSyncQueue, DocumentIngestQueue } from '../../src/modules/ingestion/queue.js';

export interface RecordingQueue extends DocumentIngestQueue, CodeSyncQueue {
  enqueued: string[];
  enqueuedRepositories: string[];
}

export function createRecordingQueue(): RecordingQueue {
  const enqueued: string[] = [];
  const enqueuedRepositories: string[] = [];
  return {
    enqueued,
    enqueuedRepositories,
    async enqueue(id: string) {
      enqueued.push(id);
    },
  };
}

export function createRecordingCodeSyncQueue(): CodeSyncQueue & { enqueued: string[] } {
  const enqueued: string[] = [];
  return {
    enqueued,
    async enqueue(repositoryId: string) {
      enqueued.push(repositoryId);
    },
  };
}

export async function createTestApp(
  options: {
    jobQueue?: DocumentIngestQueue;
    codeSyncQueue?: CodeSyncQueue;
  } & Omit<BuildAppOptions, 'logger' | 'jobQueue' | 'codeSyncQueue'> = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    ...options,
    logger: false,
    jobQueue: options.jobQueue ?? createRecordingQueue(),
    codeSyncQueue: options.codeSyncQueue ?? createRecordingCodeSyncQueue(),
  });
  await app.ready();
  return app;
}

export async function resetDatabase(app: FastifyInstance): Promise<void> {
  await app.db.execute(
    sql`TRUNCATE TABLE citations, messages, conversations, code_imports, code_symbols, code_repositories, chunks, documents, knowledge_bases, users RESTART IDENTITY CASCADE`,
  );
}
