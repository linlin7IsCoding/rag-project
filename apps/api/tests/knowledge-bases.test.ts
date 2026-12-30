import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { documents } from '../src/db/schema.js';
import { createTestApp, resetDatabase } from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

describe('US2 knowledge bases', () => {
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

  async function createAdmin() {
    const admin = await createUser(app, {
      email: 'admin@example.com',
      role: 'admin',
      password: 'Password123!',
    });
    const { body } = await login(app, 'admin@example.com', 'Password123!');
    return { admin, token: body.accessToken! };
  }

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/knowledge-bases' });
    expect(res.statusCode).toBe(401);
  });

  it('creates, lists, renames and deletes knowledge bases', async () => {
    const { token } = await createAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: '产品文档', description: '产品规范与说明' },
    });
    expect(created.statusCode).toBe(201);
    const kb = created.json();
    expect(kb).toMatchObject({
      name: '产品文档',
      description: '产品规范与说明',
      documentCount: 0,
      readyDocumentCount: 0,
    });

    const list = await app.inject({
      method: 'GET',
      url: '/api/knowledge-bases',
      headers: bearer(token),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0]).toMatchObject({ id: kb.id, name: '产品文档' });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: kb.id, name: '产品文档' });

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
      payload: { name: '产品文档 v2', description: null },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: '产品文档 v2', description: null });

    // uploads folder is cleaned on delete
    const kbUploadDir = path.join(env.UPLOAD_DIR, kb.id);
    await mkdir(kbUploadDir, { recursive: true });
    await writeFile(path.join(kbUploadDir, 'leftover.pdf'), 'x');

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
    });
    expect(deleted.statusCode).toBe(204);
    await expect(access(kbUploadDir)).rejects.toThrow();

    const afterDelete = await app.inject({
      method: 'GET',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
    });
    expect(afterDelete.statusCode).toBe(404);
    expect(afterDelete.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const repeatDelete = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
    });
    expect(repeatDelete.statusCode).toBe(404);
  });

  it('rejects duplicate names (case-insensitive) and invalid input', async () => {
    const { token } = await createAdmin();

    const first = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: 'Product Docs' },
    });
    expect(first.statusCode).toBe(201);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: '  product docs  ' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'CONFLICT' } });

    const blank = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: '   ' },
    });
    expect(blank.statusCode).toBe(400);
    expect(blank.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

    const second = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: 'Second' },
    });
    const secondId = second.json().id as string;

    const renameConflict = await app.inject({
      method: 'PATCH',
      url: `/api/knowledge-bases/${secondId}`,
      headers: bearer(token),
      payload: { name: 'PRODUCT DOCS' },
    });
    expect(renameConflict.statusCode).toBe(409);

    const emptyPatch = await app.inject({
      method: 'PATCH',
      url: `/api/knowledge-bases/${secondId}`,
      headers: bearer(token),
      payload: {},
    });
    expect(emptyPatch.statusCode).toBe(400);

    const unknown = await app.inject({
      method: 'PATCH',
      url: '/api/knowledge-bases/00000000-0000-4000-8000-000000000000',
      headers: bearer(token),
      payload: { name: 'Nope' },
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('reports document counts and ready counts per knowledge base', async () => {
    const { admin, token } = await createAdmin();
    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: 'With Docs' },
    });
    const kbId = created.json().id as string;

    await app.db.insert(documents).values([
      {
        kbId,
        filename: 'ready.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: 'hash-ready',
        storagePath: `${kbId}/ready.pdf`,
        uploadedBy: admin.id,
        status: 'ready',
        chunkCount: 3,
      },
      {
        kbId,
        filename: 'pending.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: 'hash-pending',
        storagePath: `${kbId}/pending.pdf`,
        uploadedBy: admin.id,
        status: 'pending',
      },
    ]);

    const list = await app.inject({
      method: 'GET',
      url: '/api/knowledge-bases',
      headers: bearer(token),
    });
    expect(list.json()[0]).toMatchObject({ documentCount: 2, readyDocumentCount: 1 });

    // member (non-admin) users can also use knowledge bases
    await createUser(app, { email: 'member@example.com', password: 'Password123!' });
    const memberLogin = await login(app, 'member@example.com', 'Password123!');
    const asMember = await app.inject({
      method: 'GET',
      url: '/api/knowledge-bases',
      headers: bearer(memberLogin.body.accessToken!),
    });
    expect(asMember.statusCode).toBe(200);
    expect(asMember.json()).toHaveLength(1);
  });
});
