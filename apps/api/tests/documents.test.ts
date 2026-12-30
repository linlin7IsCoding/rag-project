import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { documents } from '../src/db/schema.js';
import { createRecordingQueue, createTestApp, resetDatabase, type RecordingQueue } from './helpers/app.js';
import { bearer, createUser, login, multipartFile } from './helpers/factories.js';

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const readFixture = (name: string) => readFile(path.join(fixturesDir, name));
const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('US2 documents API', () => {
  let app: FastifyInstance;
  let queue: RecordingQueue;
  let token: string;
  let userId: string;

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
    const admin = await createUser(app, {
      email: 'admin@example.com',
      role: 'admin',
      password: 'Password123!',
    });
    userId = admin.id;
    const { body } = await login(app, 'admin@example.com', 'Password123!');
    token = body.accessToken!;
  });

  async function createKb(name = '测试库'): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function upload(
    kbId: string,
    filename: string,
    content: Buffer,
    contentType: string,
    authToken: string = token,
  ) {
    const form = multipartFile('file', filename, content, contentType);
    return app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${kbId}/documents`,
      headers: { ...bearer(authToken), ...form.headers },
      payload: form.payload,
    });
  }

  it('requires authentication', async () => {
    const kbId = await createKb();
    const requests = [
      { method: 'GET' as const, url: `/api/knowledge-bases/${kbId}/documents` },
      { method: 'GET' as const, url: '/api/documents/00000000-0000-4000-8000-000000000000' },
      { method: 'DELETE' as const, url: '/api/documents/00000000-0000-4000-8000-000000000000' },
      {
        method: 'POST' as const,
        url: '/api/documents/00000000-0000-4000-8000-000000000000/reprocess',
      },
      { method: 'GET' as const, url: '/api/documents/00000000-0000-4000-8000-000000000000/file' },
    ];
    for (const request of requests) {
      const res = await app.inject(request);
      expect(res.statusCode).toBe(401);
    }
  });

  it('lists documents and returns 404 for unknown knowledge bases', async () => {
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/knowledge-bases/00000000-0000-4000-8000-000000000000/documents',
      headers: bearer(token),
    });
    expect(unknown.statusCode).toBe(404);

    const kbId = await createKb();
    const list = await app.inject({
      method: 'GET',
      url: `/api/knowledge-bases/${kbId}/documents`,
      headers: bearer(token),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([]);
  });

  it('accepts a PDF upload asynchronously, stores the file and enqueues ingestion', async () => {
    const kbId = await createKb();
    const pdf = await readFixture('simple.pdf');

    const res = await upload(kbId, '简单样例.pdf', pdf, PDF_MIME);

    expect(res.statusCode).toBe(202);
    const doc = res.json();
    expect(doc).toMatchObject({
      kbId,
      filename: '简单样例.pdf',
      mimeType: PDF_MIME,
      sizeBytes: pdf.length,
      status: 'pending',
      errorMessage: null,
      chunkCount: 0,
    });
    expect(queue.enqueued).toEqual([doc.id]);

    const [row] = await app.db.select().from(documents).where(eq(documents.id, doc.id));
    expect(row?.uploadedBy).toBe(userId);
    await expect(access(path.join(env.UPLOAD_DIR, row!.storagePath))).resolves.toBeUndefined();

    const detail = await app.inject({
      method: 'GET',
      url: `/api/documents/${doc.id}`,
      headers: bearer(token),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: doc.id, status: 'pending' });
  });

  it('strips directory components from uploaded filenames', async () => {
    const kbId = await createKb();
    const pdf = await readFixture('simple.pdf');

    const res = await upload(kbId, '../../evil.pdf', pdf, PDF_MIME);

    expect(res.statusCode).toBe(202);
    expect(res.json().filename).toBe('evil.pdf');
  });

  it('rejects unsupported, mismatched and empty files', async () => {
    const kbId = await createKb();

    const txt = await upload(kbId, 'notes.txt', Buffer.from('hello world'), 'text/plain');
    expect(txt.statusCode).toBe(400);
    expect(txt.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

    const fakePdf = await upload(kbId, 'fake.pdf', Buffer.from('this is not a pdf'), PDF_MIME);
    expect(fakePdf.statusCode).toBe(400);

    const wrongDeclaredMime = await upload(
      kbId,
      'doc.pdf',
      await readFixture('simple.pdf'),
      'text/plain',
    );
    expect(wrongDeclaredMime.statusCode).toBe(400);

    const empty = await upload(kbId, 'empty.pdf', Buffer.alloc(0), PDF_MIME);
    expect(empty.statusCode).toBe(400);

    const docxAsPdf = await upload(kbId, 'doc.pdf', await readFixture('simple.docx'), PDF_MIME);
    expect(docxAsPdf.statusCode).toBe(400);

    const list = await app.inject({
      method: 'GET',
      url: `/api/knowledge-bases/${kbId}/documents`,
      headers: bearer(token),
    });
    expect(list.json()).toEqual([]);
    expect(queue.enqueued).toEqual([]);
  });

  it('accepts DOCX files', async () => {
    const kbId = await createKb();
    const res = await upload(kbId, '说明.docx', await readFixture('simple.docx'), DOCX_MIME);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ filename: '说明.docx', mimeType: DOCX_MIME, status: 'pending' });
  });

  it('rejects duplicate content within the same knowledge base only', async () => {
    const kbA = await createKb('A');
    const kbB = await createKb('B');
    const pdf = await readFixture('simple.pdf');

    expect((await upload(kbA, 'a.pdf', pdf, PDF_MIME)).statusCode).toBe(202);

    const duplicate = await upload(kbA, 'a-again.pdf', pdf, PDF_MIME);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'CONFLICT' } });

    const otherKb = await upload(kbB, 'a.pdf', pdf, PDF_MIME);
    expect(otherKb.statusCode).toBe(202);
  });

  it('reprocesses only when the document is not already being processed', async () => {
    const kbId = await createKb();
    const pdf = await readFixture('simple.pdf');
    const doc = (await upload(kbId, 'a.pdf', pdf, PDF_MIME)).json();

    // pending -> conflict
    const whilePending = await app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/reprocess`,
      headers: bearer(token),
    });
    expect(whilePending.statusCode).toBe(409);

    // processing -> conflict
    await app.db
      .update(documents)
      .set({ status: 'processing' })
      .where(eq(documents.id, doc.id));
    const whileProcessing = await app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/reprocess`,
      headers: bearer(token),
    });
    expect(whileProcessing.statusCode).toBe(409);

    // ready -> accepted and re-enqueued
    await app.db
      .update(documents)
      .set({ status: 'ready', errorMessage: 'old error' })
      .where(eq(documents.id, doc.id));
    queue.enqueued.length = 0;
    const reprocess = await app.inject({
      method: 'POST',
      url: `/api/documents/${doc.id}/reprocess`,
      headers: bearer(token),
    });
    expect(reprocess.statusCode).toBe(202);
    expect(reprocess.json()).toMatchObject({ id: doc.id, status: 'pending', errorMessage: null });
    expect(queue.enqueued).toEqual([doc.id]);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/documents/00000000-0000-4000-8000-000000000000/reprocess',
      headers: bearer(token),
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('downloads the original file and deletes documents with their files', async () => {
    const kbId = await createKb();
    const pdf = await readFixture('simple.pdf');
    const doc = (await upload(kbId, '下载测试.pdf', pdf, PDF_MIME)).json();
    const [row] = await app.db.select().from(documents).where(eq(documents.id, doc.id));
    const absolutePath = path.join(env.UPLOAD_DIR, row!.storagePath);

    const download = await app.inject({
      method: 'GET',
      url: `/api/documents/${doc.id}/file`,
      headers: bearer(token),
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toContain(PDF_MIME);
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(download.rawPayload.equals(pdf)).toBe(true);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${doc.id}`,
      headers: bearer(token),
    });
    expect(deleted.statusCode).toBe(204);
    await expect(access(absolutePath)).rejects.toThrow();

    const afterDelete = await app.inject({
      method: 'GET',
      url: `/api/documents/${doc.id}`,
      headers: bearer(token),
    });
    expect(afterDelete.statusCode).toBe(404);

    const repeatDelete = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${doc.id}`,
      headers: bearer(token),
    });
    expect(repeatDelete.statusCode).toBe(404);
  });

  it('marks the document failed when enqueueing fails', async () => {
    const failingQueue = {
      async enqueue(): Promise<void> {
        throw new Error('queue down');
      },
    };
    const failingApp = await createTestApp({ jobQueue: failingQueue });
    try {
      await resetDatabase(failingApp);
      await createUser(failingApp, {
        email: 'admin@example.com',
        role: 'admin',
        password: 'Password123!',
      });
      const loginRes = await login(failingApp, 'admin@example.com', 'Password123!');
      const failingToken = loginRes.body.accessToken!;
      const kbRes = await failingApp.inject({
        method: 'POST',
        url: '/api/knowledge-bases',
        headers: bearer(failingToken),
        payload: { name: 'KB' },
      });
      const kbId = kbRes.json().id as string;

      const form = multipartFile('file', 'a.pdf', await readFixture('simple.pdf'), PDF_MIME);
      const res = await failingApp.inject({
        method: 'POST',
        url: `/api/knowledge-bases/${kbId}/documents`,
        headers: { ...bearer(failingToken), ...form.headers },
        payload: form.payload,
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });

      const list = await failingApp.inject({
        method: 'GET',
        url: `/api/knowledge-bases/${kbId}/documents`,
        headers: bearer(failingToken),
      });
      expect(list.json()).toHaveLength(1);
      expect(list.json()[0]).toMatchObject({
        status: 'failed',
        errorMessage: '任务入队失败，请重试',
      });
    } finally {
      await failingApp.close();
    }
  });
});
