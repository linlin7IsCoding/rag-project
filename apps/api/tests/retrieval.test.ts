import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunks, documents, knowledgeBases } from '../src/db/schema.js';
import { segmentForTsv } from '../src/modules/ingestion/jieba.js';
import { createTestApp, resetDatabase } from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

interface SeedChunk {
  content: string;
  page?: number | null;
  headingPath?: string | null;
}

describe('US3 retrieval search', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
  });

  async function loginToken(email: string, password: string) {
    const { body } = await login(app, email, password);
    if (!body.accessToken) throw new Error('login failed');
    return body.accessToken;
  }

  async function createKb(name: string, userId: string) {
    const [kb] = await app.db
      .insert(knowledgeBases)
      .values({ name, createdBy: userId })
      .returning();
    if (!kb) throw new Error('failed to create kb');
    return kb;
  }

  async function addDocument(
    kbId: string,
    userId: string,
    filename: string,
    status: string,
    seedChunks: SeedChunk[],
  ) {
    const [doc] = await app.db
      .insert(documents)
      .values({
        kbId,
        filename,
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: randomUUID(),
        storagePath: `/tmp/${randomUUID()}.pdf`,
        status,
        chunkCount: seedChunks.length,
        uploadedBy: userId,
      })
      .returning();
    if (!doc) throw new Error('failed to create document');

    const embeddings = await app.embedder.embed(seedChunks.map((chunk) => chunk.content));
    await app.db.insert(chunks).values(
      seedChunks.map((chunk, index) => ({
        documentId: doc.id,
        kbId,
        chunkIndex: index,
        content: chunk.content,
        contentTsv: sql`to_tsvector('simple', ${segmentForTsv(chunk.content)})`,
        tokenCount: Math.max(1, Math.ceil(chunk.content.length / 2)),
        page: chunk.page ?? null,
        headingPath: chunk.headingPath ?? null,
        embedding: embeddings[index]!,
      })),
    );
    return doc;
  }

  async function search(token: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/api/retrieval/search',
      headers: bearer(token),
      payload,
    });
  }

  it('requires authentication', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/retrieval/search',
      payload: { query: '你好', kbIds: [randomUUID()] },
    });
    expect(res.statusCode).toBe(401);
  });

  it('validates query, kbIds and topK', async () => {
    await createUser(app, { email: 'member@example.com' });
    const token = await loginToken('member@example.com', 'Password123!');

    expect((await search(token, { query: '   ', kbIds: [randomUUID()] })).statusCode).toBe(400);
    expect((await search(token, { query: '你好', kbIds: ['not-a-uuid'] })).statusCode).toBe(400);
    expect((await search(token, { query: '你好', kbIds: [] })).statusCode).toBe(200);
    expect((await search(token, { query: '你好' })).statusCode).toBe(200);
    expect(
      (await search(token, { query: '你好', kbIds: [randomUUID()], topK: 11 })).statusCode,
    ).toBe(400);
    expect(
      (await search(token, { query: '你好', kbIds: [randomUUID()], topK: 0 })).statusCode,
    ).toBe(400);
  });

  it('ranks an exact match first with dense and sparse ranks and RRF score', async () => {
    const user = await createUser(app, { email: 'u@example.com' });
    const token = await loginToken('u@example.com', user.password);
    const kb = await createKb('产品文档', user.id);

    const exact = '光合作用是植物将光能转化为化学能的过程';
    const doc = await addDocument(kb.id, user.id, '生物.pdf', 'ready', [
      { content: exact, page: 1 },
      { content: '量子力学描述微观粒子的运动规律', page: 2 },
      { content: '叶绿体是光合作用发生的主要场所', page: 3 },
    ]);

    const res = await search(token, { query: exact, kbIds: [kb.id] });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as {
      results: Array<{
        chunkId: string;
        documentId: string;
        documentName: string;
        page: number | null;
        headingPath: string | null;
        content: string;
        denseRank: number | null;
        sparseRank: number | null;
        rrfScore: number;
      }>;
    };

    expect(results).toHaveLength(3);
    const top = results[0]!;
    expect(top.content).toBe(exact);
    expect(top.documentId).toBe(doc.id);
    expect(top.documentName).toBe('生物.pdf');
    expect(top.page).toBe(1);
    expect(top.denseRank).toBe(1);
    expect(top.sparseRank).toBe(1);
    expect(top.rrfScore).toBeCloseTo(2 / (60 + 1), 6);
    expect(results[1]!.rrfScore).toBeLessThan(top.rrfScore);
  });

  it('matches Chinese keywords through the full-text channel', async () => {
    const user = await createUser(app, { email: 'u@example.com' });
    const token = await loginToken('u@example.com', user.password);
    const kb = await createKb('产品文档', user.id);

    await addDocument(kb.id, user.id, '生物.pdf', 'ready', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
      { content: '量子力学描述微观粒子的运动规律' },
      { content: '叶绿体是光合作用发生的主要场所' },
    ]);

    const res = await search(token, { query: '叶绿体', kbIds: [kb.id] });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as {
      results: Array<{ content: string; sparseRank: number | null; rrfScore: number }>;
    };

    const top = results[0]!;
    expect(top.content).toContain('叶绿体');
    expect(top.sparseRank).toBe(1);
    expect(top.rrfScore).toBeGreaterThan(results[1]!.rrfScore);
  });

  it('respects topK and only returns ready documents from the selected knowledge bases', async () => {
    const user = await createUser(app, { email: 'u@example.com' });
    const token = await loginToken('u@example.com', user.password);
    const kb1 = await createKb('知识库一', user.id);
    const kb2 = await createKb('知识库二', user.id);

    await addDocument(kb1.id, user.id, 'a.pdf', 'ready', [
      { content: '独特关键词甲出现在这里' },
      { content: '第二条普通内容' },
      { content: '第三条普通内容' },
    ]);
    await addDocument(kb2.id, user.id, 'b.pdf', 'ready', [
      { content: '独特关键词甲出现在这里' },
    ]);
    await addDocument(kb1.id, user.id, 'c.pdf', 'pending', [
      { content: '独特关键词甲出现在这里' },
    ]);

    const res = await search(token, { query: '独特关键词甲', kbIds: [kb1.id], topK: 2 });
    expect(res.statusCode).toBe(200);
    const { results } = res.json() as {
      results: Array<{ documentName: string; content: string }>;
    };
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.documentName === 'a.pdf')).toBe(true);
    expect(results.some((r) => r.documentName === 'c.pdf')).toBe(false);
  });

  it('searches all knowledge bases when kbIds is omitted or empty', async () => {
    const user = await createUser(app, { email: 'u@example.com' });
    const token = await loginToken('u@example.com', user.password);
    const kb1 = await createKb('知识库一', user.id);
    const kb2 = await createKb('知识库二', user.id);

    await addDocument(kb1.id, user.id, 'a.pdf', 'ready', [{ content: '跨库检索测试内容甲' }]);
    await addDocument(kb2.id, user.id, 'b.pdf', 'ready', [{ content: '跨库检索测试内容乙' }]);

    for (const payload of [
      { query: '跨库检索测试内容', topK: 5 },
      { query: '跨库检索测试内容', kbIds: [], topK: 5 },
    ]) {
      const res = await search(token, payload);
      expect(res.statusCode).toBe(200);
      const { results } = res.json() as { results: Array<{ documentName: string }> };
      expect(results.map((r) => r.documentName).sort()).toEqual(['a.pdf', 'b.pdf']);
    }
  });

  it('returns an empty list when no ready documents exist in the selected knowledge bases', async () => {
    const user = await createUser(app, { email: 'u@example.com' });
    const token = await loginToken('u@example.com', user.password);
    const kb = await createKb('空知识库', user.id);
    await addDocument(kb.id, user.id, 'pending.pdf', 'pending', [
      { content: '尚未就绪的文档内容' },
    ]);

    const res = await search(token, { query: '文档内容', kbIds: [kb.id] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ results: [] });
  });
});
