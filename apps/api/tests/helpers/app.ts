import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

export async function createTestApp(): Promise<FastifyInstance> {
  const app = await buildApp({ logger: false });
  await app.ready();
  return app;
}

export async function resetDatabase(app: FastifyInstance): Promise<void> {
  await app.db.execute(
    sql`TRUNCATE TABLE citations, messages, conversations, chunks, documents, knowledge_bases, users RESTART IDENTITY CASCADE`,
  );
}
