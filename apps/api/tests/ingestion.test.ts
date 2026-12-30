import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { chunks, documents } from '../src/db/schema.js';
import {
  EmbeddingUpstreamError,
  FakeEmbeddingProvider,
  type EmbeddingProvider,
} from '../src/modules/ingestion/embedder.js';
import { segmentForTsv } from '../src/modules/ingestion/jieba.js';
import {
  processIngestJob,
  sweepStuckDocuments,
  type IngestDeps,
} from '../src/modules/ingestion/service.js';
import {
  createRecordingQueue,
  createTestApp,
  resetDatabase,
  type RecordingQueue,
} from './helpers/app.js';
import { bearer, createUser, login, multipartFile } from './helpers/factories.js';

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const readFixture = (name: string) => readFile(path.join(fixturesDir, name));
const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('US2 ingestion pipeline', () => {
  let app: FastifyInstance;
  let queue: RecordingQueue;
  let token: string;
  let kbId: string;
  const embedder = new FakeEmbeddingProvider(1024);

  beforeAll(async () => {
    queue = createRecordingQueue();
    app = await createTestApp({ jobQueue: queue });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    queue.enqueued.length = 0;
    await createUser(app, { email: 'admin@example.com', role: 'admin', password: 'Password123!' });
    const loginRes = await login(app, 'admin@example.com', 'Password123!');
    token = loginRes.body.accessToken!;
    const kbRes = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: '测试库' },
    });
    kbId = kbRes.json().id as string;
  });

  async function upload(filename: string, content: Buffer, contentType: string): Promise<string> {
    const form = multipartFile('file', filename, content, contentType);
    const res = await app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${kbId}/documents`,
      headers: { ...bearer(token), ...form.headers },
      payload: form.payload,
    });
    expect(res.statusCode).toBe(202);
    return res.json().id as string;
  }

  function deps(embeddingProvider: EmbeddingProvider = embedder, retryLimit = 2): IngestDeps & { retryLimit: number } {
    return { db: app.db, embedder: embeddingProvider, uploadDir: env.UPLOAD_DIR, retryLimit };
  }

  async function getDoc(documentId: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/documents/${documentId}`,
      headers: bearer(token),
    });
    return res.json();
  }

  it('ingests a PDF end to end: chunks with vectors, pages and full-text index', async () => {
    const documentId = await upload('simple.pdf', await readFixture('simple.pdf'), PDF_MIME);
    expect((await getDoc(documentId)).status).toBe('pending');

    await processIngestJob(deps(), { documentId, retryCount: 0 });

    const doc = await getDoc(documentId);
    expect(doc).toMatchObject({
      status: 'ready',
      pageCount: 2,
      errorMessage: null,
    });
    expect(doc.chunkCount).toBeGreaterThan(0);
    expect(doc.processedAt).toBeTypeOf('string');

    const rows = await app.db.select().from(chunks).where(eq(chunks.documentId, documentId));
    expect(rows).toHaveLength(doc.chunkCount);
    expect(rows.map((r) => r.chunkIndex)).toEqual(rows.map((_, i) => i));
    for (const row of rows) {
      expect(row.embedding).toHaveLength(1024);
      expect(row.contentTsv.length).toBeGreaterThan(0);
      expect(row.tokenCount).toBeLessThanOrEqual(env.CHUNK_MAX_TOKENS);
      expect(row.kbId).toBe(kbId);
    }
    expect(new Set(rows.map((r) => r.page))).toEqual(new Set([1, 2]));
  });

  it('ingests a DOCX with heading paths and makes Chinese content searchable via jieba tsvector', async () => {
    const documentId = await upload('simple.docx', await readFixture('simple.docx'), DOCX_MIME);

    await processIngestJob(deps(), { documentId, retryCount: 0 });

    const doc = await getDoc(documentId);
    expect(doc).toMatchObject({ status: 'ready', pageCount: null, errorMessage: null });

    const rows = await app.db
      .select()
      .from(chunks)
      .where(eq(chunks.documentId, documentId))
      .orderBy(chunks.chunkIndex);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.headingPath === '第一章 概述 > 1.1 背景')).toBe(true);
    expect(rows.some((r) => r.content.startsWith('【第二章 使用说明】'))).toBe(true);

    const segmented = segmentForTsv('检索增强生成');
    const matched = await app.db.execute(
      sql`select count(*)::int as count from chunks
          where document_id = ${documentId}
            and content_tsv @@ plainto_tsquery('simple', ${segmented})`,
    );
    expect((matched[0] as { count: number }).count).toBeGreaterThan(0);
  });

  it('marks PDFs without extractable text as failed without retrying', async () => {
    const documentId = await upload('empty.pdf', await readFixture('empty.pdf'), PDF_MIME);

    await processIngestJob(deps(), { documentId, retryCount: 0 });

    const doc = await getDoc(documentId);
    expect(doc).toMatchObject({ status: 'failed', errorMessage: '未提取到文本', chunkCount: 0 });
    const rows = await app.db.select().from(chunks).where(eq(chunks.documentId, documentId));
    expect(rows).toHaveLength(0);
  });

  it('retries transient embedder failures, then marks failed once retries are exhausted', async () => {
    const alwaysFailing: EmbeddingProvider = {
      async embed() {
        throw new EmbeddingUpstreamError('嵌入服务返回 503：service unavailable', {
          retryable: true,
        });
      },
    };
    const documentId = await upload('simple.pdf', await readFixture('simple.pdf'), PDF_MIME);

    // first attempt: handler rethrows so the queue retries; document goes back to pending
    await expect(processIngestJob(deps(alwaysFailing), { documentId, retryCount: 0 })).rejects.toThrow(
      '503',
    );
    expect(await getDoc(documentId)).toMatchObject({ status: 'pending', errorMessage: null });

    // final attempt (retryCount === retryLimit): no rethrow, document marked failed with a safe reason
    await processIngestJob(deps(alwaysFailing), { documentId, retryCount: 2 });
    const failed = await getDoc(documentId);
    expect(failed.status).toBe('failed');
    expect(failed.errorMessage).toBe('嵌入服务暂时不可用，请稍后重试');
  });

  it('replaces chunks on reprocess without creating duplicates', async () => {
    const documentId = await upload('simple.pdf', await readFixture('simple.pdf'), PDF_MIME);
    await processIngestJob(deps(), { documentId, retryCount: 0 });
    const first = await getDoc(documentId);

    const reprocess = await app.inject({
      method: 'POST',
      url: `/api/documents/${documentId}/reprocess`,
      headers: bearer(token),
    });
    expect(reprocess.statusCode).toBe(202);

    await processIngestJob(deps(), { documentId, retryCount: 0 });

    const second = await getDoc(documentId);
    expect(second.status).toBe('ready');
    expect(second.chunkCount).toBe(first.chunkCount);
    const rows = await app.db.select().from(chunks).where(eq(chunks.documentId, documentId));
    expect(rows).toHaveLength(first.chunkCount);
    expect(rows.map((r) => r.chunkIndex).sort((a, b) => a - b)).toEqual(
      Array.from({ length: first.chunkCount }, (_, i) => i),
    );
  });

  it('never writes chunks back for a document deleted mid-flight', async () => {
    const processingDocId = await upload('simple.pdf', await readFixture('simple.pdf'), PDF_MIME);
    await app.db
      .update(documents)
      .set({ status: 'processing' })
      .where(eq(documents.id, processingDocId));

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${processingDocId}`,
      headers: bearer(token),
    });
    expect(deleted.statusCode).toBe(204);

    await processIngestJob(deps(), { documentId: processingDocId, retryCount: 0 });

    const rows = await app.db.select().from(chunks).where(eq(chunks.documentId, processingDocId));
    expect(rows).toHaveLength(0);
    const docRows = await app.db.select().from(documents).where(eq(documents.id, processingDocId));
    expect(docRows).toHaveLength(0);
  });

  it('sweeps documents stuck in processing for more than ten minutes', async () => {
    const staleId = await upload('stale.pdf', await readFixture('simple.pdf'), PDF_MIME);
    await app.db
      .update(documents)
      .set({ status: 'processing', updatedAt: new Date(Date.now() - 11 * 60 * 1000) })
      .where(eq(documents.id, staleId));

    const freshId = await upload('fresh.docx', await readFixture('simple.docx'), DOCX_MIME);
    await app.db
      .update(documents)
      .set({ status: 'processing' })
      .where(eq(documents.id, freshId));

    const swept = await sweepStuckDocuments(app.db);
    expect(swept).toBe(1);

    expect(await getDoc(staleId)).toMatchObject({
      status: 'failed',
      errorMessage: '处理超时，请重试',
    });
    expect(await getDoc(freshId)).toMatchObject({ status: 'processing', errorMessage: null });
  });

  it('cascades documents and chunks when the knowledge base is deleted', async () => {
    const documentId = await upload('simple.pdf', await readFixture('simple.pdf'), PDF_MIME);
    await processIngestJob(deps(), { documentId, retryCount: 0 });
    const before = await app.db.select().from(chunks).where(eq(chunks.documentId, documentId));
    expect(before.length).toBeGreaterThan(0);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge-bases/${kbId}`,
      headers: bearer(token),
    });
    expect(deleted.statusCode).toBe(204);

    const remainingChunks = await app.db.select().from(chunks).where(eq(chunks.kbId, kbId));
    expect(remainingChunks).toHaveLength(0);
    const remainingDocs = await app.db.select().from(documents).where(eq(documents.kbId, kbId));
    expect(remainingDocs).toHaveLength(0);
  });
});
