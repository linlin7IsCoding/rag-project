import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  chunks,
  codeImports,
  codeRepositories,
  codeSymbols,
  documents,
  knowledgeBases,
} from '../src/db/schema.js';
import { FakeEmbeddingProvider, type EmbeddingProvider } from '../src/modules/ingestion/embedder.js';
import {
  languageForPath,
  mimeForLanguage,
  type AcceptedCodeFile,
} from '../src/modules/code/file-filter.js';
import {
  CodeSyncError,
  type GitHubClient,
} from '../src/modules/code/github-client.js';
import {
  processCodeSyncJob,
  type CodeSyncJobContext,
} from '../src/modules/code/sync-service.js';
import {
  createRecordingCodeSyncQueue,
  createRecordingQueue,
  createTestApp,
  resetDatabase,
} from './helpers/app.js';
import { bearer, createUser, login, multipartFile } from './helpers/factories.js';

function makeFile(path: string, content: string): AcceptedCodeFile {
  const language = languageForPath(path) ?? 'text';
  return { path, content: Buffer.from(content, 'utf8'), language };
}

class CountingEmbedder implements EmbeddingProvider {
  readonly delegate = new FakeEmbeddingProvider(1024);
  calls = 0;
  texts = 0;

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    this.texts += texts.length;
    return this.delegate.embed(texts);
  }
}

function createFakeGitHub(handler: {
  resolve?: GitHubClient['resolveCommit'];
  download?: GitHubClient['downloadTarball'];
}): GitHubClient {
  return {
    resolveCommit: handler.resolve ?? (async () => 'a'.repeat(40)),
    downloadTarball:
      handler.download ??
      (async () => ({
        files: [],
        skipped: { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 },
      })),
  };
}

const CHUNK_OPTIONS = { targetTokens: 500, maxTokens: 800, overlapTokens: 80 };

const FILE_A_V1 = `import { b } from './b.js';

export function alpha(input: string): string {
  return b(input);
}
`;

const FILE_A_V2 = `import { b } from './b.js';

export function alpha(input: string): string {
  return b(input);
}

export function gamma(): number {
  return 42;
}
`;

const FILE_B = `export function b(value: string): string {
  return value.trim();
}
`;

const FILE_PY = `def helper():
    return 1
`;

describe('US1 code knowledge base', () => {
  let app: FastifyInstance;
  let codeSyncQueue: ReturnType<typeof createRecordingCodeSyncQueue>;
  let token: string;

  beforeAll(async () => {
    codeSyncQueue = createRecordingCodeSyncQueue();
    app = await createTestApp({ jobQueue: createRecordingQueue(), codeSyncQueue });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    codeSyncQueue.enqueued.length = 0;
    await createUser(app, { email: 'admin@example.com', role: 'admin', password: 'Password123!' });
    const loginRes = await login(app, 'admin@example.com', 'Password123!');
    token = loginRes.body.accessToken!;
  });

  async function createCodeKb(overrides: Record<string, unknown> = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: {
        name: '代码库',
        type: 'code',
        code: { repoUrl: 'https://github.com/acme/demo.git' },
        ...overrides,
      },
    });
  }

  it('creates a code knowledge base and enqueues the first sync', async () => {
    const res = await createCodeKb();
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({
      name: '代码库',
      type: 'code',
      repository: {
        repoUrl: 'https://github.com/acme/demo',
        owner: 'acme',
        name: 'demo',
        ref: null,
        status: 'pending',
        fileCount: 0,
        chunkCount: 0,
      },
    });
    expect(body.repository.status).toBe('pending');
    const repoRows = await app.db.select().from(codeRepositories);
    expect(repoRows).toHaveLength(1);
    expect(codeSyncQueue.enqueued).toEqual([repoRows[0]!.id]);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/knowledge-bases/${body.id}`,
      headers: bearer(token),
    });
    expect(detail.json().repository.repoUrl).toBe('https://github.com/acme/demo');

    const list = await app.inject({ method: 'GET', url: '/api/knowledge-bases', headers: bearer(token) });
    expect(list.json()[0]).toMatchObject({ type: 'code' });
  });

  it('validates repo url and type-specific payloads', async () => {
    for (const payload of [
      { name: 'a', type: 'code', code: { repoUrl: 'https://gitlab.com/a/b' } },
      { name: 'b', type: 'code', code: { repoUrl: 'https://github.com/a/b/tree/main' } },
      { name: 'c', type: 'code' },
      { name: 'd', type: 'document', code: { repoUrl: 'https://github.com/a/b' } },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/knowledge-bases',
        headers: bearer(token),
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }

    expect((await createCodeKb({ name: '重名' })).statusCode).toBe(201);
    expect((await createCodeKb({ name: '重名' })).statusCode).toBe(409);
  });

  it('rejects document upload and reprocess for code knowledge bases', async () => {
    const kbRes = await createCodeKb();
    const kbId = kbRes.json().id as string;
    const form = multipartFile('file', 'a.pdf', Buffer.from('%PDF-1.4'), 'application/pdf');
    const upload = await app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${kbId}/documents`,
      headers: { ...bearer(token), ...form.headers },
      payload: form.payload,
    });
    expect(upload.statusCode).toBe(400);
    expect(upload.json().error.message).toContain('不支持上传');

    const [doc] = await app.db
      .insert(documents)
      .values({
        kbId,
        filename: 'src/a.ts',
        mimeType: mimeForLanguage('typescript'),
        sizeBytes: 10,
        contentHash: 'hash',
        storagePath: 'github://acme/demo@x/src/a.ts',
        sourceType: 'github',
        uploadedBy: (await app.db.select().from(knowledgeBases))[0]!.createdBy,
      })
      .returning();
    const reprocess = await app.inject({
      method: 'POST',
      url: `/api/documents/${doc!.id}/reprocess`,
      headers: bearer(token),
    });
    expect(reprocess.statusCode).toBe(400);
    expect(reprocess.json().error.message).toContain('同步');
  });

  it('rejects sync for document knowledge bases and unknown knowledge bases', async () => {
    const docKb = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name: '文档库' },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${docKb.json().id}/sync`,
      headers: bearer(token),
    });
    expect(res.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases/00000000-0000-4000-8000-000000000000/sync',
      headers: bearer(token),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('syncs a repository, indexes symbols/imports and supports incremental updates', async () => {
    const kbRes = await createCodeKb();
    const kbId = kbRes.json().id as string;
    const [repo] = await app.db.select().from(codeRepositories);
    const embedder = new CountingEmbedder();

    let files: AcceptedCodeFile[] = [
      makeFile('src/a.ts', FILE_A_V1),
      makeFile('src/b.ts', FILE_B),
      makeFile('pkg/m.py', FILE_PY),
      makeFile('docs/empty.ts', ''),
    ];
    let sha = '1'.repeat(40);
    const deps: CodeSyncJobContext = {
      db: app.db,
      github: createFakeGitHub({
        resolve: async () => sha,
        download: async () => ({
          files,
          skipped: { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 },
        }),
      }),
      embedder,
      retryLimit: 2,
      chunkOptions: CHUNK_OPTIONS,
    };

    await processCodeSyncJob(deps, { repositoryId: repo!.id, retryCount: 0 });

    const readyRepo = (await app.db.select().from(codeRepositories))[0]!;
    expect(readyRepo).toMatchObject({
      status: 'ready',
      currentCommitSha: sha,
      errorMessage: null,
      fileCount: 4,
    });
    expect(readyRepo.chunkCount).toBeGreaterThanOrEqual(3);
    expect(readyRepo.lastSyncedAt).not.toBeNull();

    const docs = await app.db.select().from(documents).where(eq(documents.kbId, kbId));
    const docByPath = new Map(docs.map((doc) => [doc.filename, doc]));
    expect(docs).toHaveLength(4);
    for (const doc of docs) {
      expect(doc).toMatchObject({ sourceType: 'github', status: 'ready' });
    }
    expect(docByPath.get('src/a.ts')).toMatchObject({
      rawContent: FILE_A_V1,
      lineCount: 5,
      mimeType: 'text/x-typescript',
    });
    expect(docByPath.get('src/a.ts')!.chunkCount).toBeGreaterThan(0);

    const chunkRows = await app.db.select().from(chunks).where(eq(chunks.kbId, kbId));
    const alphaChunk = chunkRows.find((chunk) => chunk.symbolName === 'alpha');
    expect(alphaChunk).toMatchObject({
      symbolKind: 'function',
      language: 'typescript',
      startLine: 3,
      endLine: 5,
      page: null,
    });

    const symbols = await app.db.select().from(codeSymbols).where(eq(codeSymbols.kbId, kbId));
    expect(symbols.map((s) => s.qualifiedName)).toEqual(
      expect.arrayContaining(['alpha', 'b', 'helper']),
    );

    const imports = await app.db.select().from(codeImports).where(eq(codeImports.kbId, kbId));
    const importA = imports.find((imp) => imp.specifier === './b.js');
    expect(importA?.resolvedDocumentId).toBe(docByPath.get('src/b.ts')!.id);

    // Second sync with identical snapshot: nothing re-embedded, no new documents.
    const callsBefore = embedder.calls;
    await processCodeSyncJob(deps, { repositoryId: repo!.id, retryCount: 0 });
    expect(embedder.calls).toBe(callsBefore);
    expect(await app.db.select().from(documents).where(eq(documents.kbId, kbId))).toHaveLength(4);

    // Incremental change: a.ts changed, c.ts added, b.ts removed.
    sha = '2'.repeat(40);
    files = [
      makeFile('src/a.ts', FILE_A_V2),
      makeFile('src/c.ts', 'export const c = 1;\n'),
      makeFile('pkg/m.py', FILE_PY),
      makeFile('docs/empty.ts', ''),
    ];
    await processCodeSyncJob(deps, { repositoryId: repo!.id, retryCount: 0 });

    const afterDocs = await app.db.select().from(documents).where(eq(documents.kbId, kbId));
    const afterPaths = afterDocs.map((doc) => doc.filename).sort();
    expect(afterPaths).toEqual(['docs/empty.ts', 'pkg/m.py', 'src/a.ts', 'src/c.ts']);
    expect(afterDocs.find((doc) => doc.filename === 'src/a.ts')!.contentHash).not.toBe(
      docByPath.get('src/a.ts')!.contentHash,
    );

    const gamma = await app.db
      .select()
      .from(codeSymbols)
      .where(and(eq(codeSymbols.kbId, kbId), eq(codeSymbols.name, 'gamma')));
    expect(gamma).toHaveLength(1);
    const bSymbols = await app.db
      .select()
      .from(codeSymbols)
      .where(and(eq(codeSymbols.kbId, kbId), eq(codeSymbols.name, 'b')));
    expect(bSymbols).toHaveLength(0);
    const unresolved = await app.db.select().from(codeImports).where(eq(codeImports.kbId, kbId));
    expect(unresolved.find((imp) => imp.specifier === './b.js')?.resolvedDocumentId).toBeNull();

    const finalRepo = (await app.db.select().from(codeRepositories))[0]!;
    expect(finalRepo.currentCommitSha).toBe(sha);
    expect(finalRepo.fileCount).toBe(4);
  });

  it('handles permanent failures with safe messages and retries transient failures', async () => {
    const kbRes = await createCodeKb();
    expect(kbRes.statusCode).toBe(201);
    const [repo] = await app.db.select().from(codeRepositories);

    const failing = createFakeGitHub({
      resolve: async () => {
        throw new CodeSyncError('not_found', 'status 404 body sk-secret');
      },
    });
    const deps: CodeSyncJobContext = {
      db: app.db,
      github: failing,
      embedder: new CountingEmbedder(),
      retryLimit: 2,
      chunkOptions: CHUNK_OPTIONS,
    };

    // Permanent: fails immediately without rethrow.
    await processCodeSyncJob(deps, { repositoryId: repo!.id, retryCount: 0 });
    let row = (await app.db.select().from(codeRepositories))[0]!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('仓库不存在或无权访问');
    expect(row.errorMessage).not.toContain('sk-secret');

    // Transient: rethrows for pg-boss retry and returns to pending.
    const transientDeps: CodeSyncJobContext = {
      ...deps,
      github: createFakeGitHub({
        resolve: async () => {
          throw new CodeSyncError('network', 'socket hang up');
        },
      }),
    };
    await expect(
      processCodeSyncJob(transientDeps, { repositoryId: repo!.id, retryCount: 0 }),
    ).rejects.toThrow();
    row = (await app.db.select().from(codeRepositories))[0]!;
    expect(row.status).toBe('pending');

    // Final retry exhaustion: failed with safe message.
    await processCodeSyncJob(transientDeps, { repositoryId: repo!.id, retryCount: 2 });
    row = (await app.db.select().from(codeRepositories))[0]!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe('GitHub 服务暂时不可用，请稍后重试');
  });

  it('exposes sync endpoint with 202/409 and cascades deletion of a code knowledge base', async () => {
    const kbRes = await createCodeKb();
    const kbId = kbRes.json().id as string;
    const [repo] = await app.db.select().from(codeRepositories);

    // pending → sync returns 409
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${kbId}/sync`,
      headers: bearer(token),
    });
    expect(conflict.statusCode).toBe(409);

    await processCodeSyncJob(
      {
        db: app.db,
        github: createFakeGitHub({
          download: async () => ({
            files: [makeFile('src/a.ts', FILE_A_V1)],
            skipped: { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 },
          }),
        }),
        embedder: new CountingEmbedder(),
        retryLimit: 2,
        chunkOptions: CHUNK_OPTIONS,
      },
      { repositoryId: repo!.id, retryCount: 0 },
    );

    codeSyncQueue.enqueued.length = 0;
    const ok = await app.inject({
      method: 'POST',
      url: `/api/knowledge-bases/${kbId}/sync`,
      headers: bearer(token),
    });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toEqual({ status: 'pending' });
    expect(codeSyncQueue.enqueued).toEqual([repo!.id]);

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge-bases/${kbId}`,
      headers: bearer(token),
    });
    expect(del.statusCode).toBe(204);
    expect(await app.db.select().from(codeRepositories)).toHaveLength(0);
    expect(await app.db.select().from(documents)).toHaveLength(0);
    expect(await app.db.select().from(chunks)).toHaveLength(0);
    expect(await app.db.select().from(codeSymbols)).toHaveLength(0);
    expect(await app.db.select().from(codeImports)).toHaveLength(0);
    expect(
      (await app.db.execute(sql`select count(*)::int as n from knowledge_bases`))[0],
    ).toMatchObject({ n: 0 });
  });
});
