import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { citations, chunks, codeRepositories, documents, knowledgeBases } from '../src/db/schema.js';
import { ScriptedFakeChatModel } from '../src/modules/chat/model.js';
import { RETRIEVAL_TOOL_NAME } from '../src/modules/chat/retrieval-tool.js';
import { languageForPath, type AcceptedCodeFile } from '../src/modules/code/file-filter.js';
import type { GitHubClient } from '../src/modules/code/github-client.js';
import { processCodeSyncJob } from '../src/modules/code/sync-service.js';
import { segmentForTsv } from '../src/modules/ingestion/jieba.js';
import {
  createRecordingCodeSyncQueue,
  createRecordingQueue,
  createTestApp,
  resetDatabase,
} from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

function makeFile(path: string, content: string): AcceptedCodeFile {
  return { path, content: Buffer.from(content, 'utf8'), language: languageForPath(path) ?? 'text' };
}

const CHAT_FILE = `export function createUniqueSymbol(input: string): string {
  return input.trim();
}

export class Runner {
  executeJob(value: number): number {
    return value + 1;
  }
}
`;

const SKIPPED = { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 };

function parseUiStream(body: string): Array<{ type: string; [key: string]: unknown }> {
  const out: Array<{ type: string; [key: string]: unknown }> = [];
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    out.push(JSON.parse(payload) as { type: string });
  }
  return out;
}

function uiMessages(text: string) {
  return [{ id: 'ui-0', role: 'user', parts: [{ type: 'text', text }] }];
}

describe('US2 code retrieval and citations', () => {
  let app: FastifyInstance;
  let token: string;
  let userId: string;
  let codeKbId: string;
  let repoId: string;
  let docKbId: string;

  beforeAll(async () => {
    app = await createTestApp({
      jobQueue: createRecordingQueue(),
      codeSyncQueue: createRecordingCodeSyncQueue(),
      chatModel: () => new ScriptedFakeChatModel(),
    });
  });

  afterAll(async () => {
    await app.close();
  });

  async function syncSampleCode(): Promise<void> {
    const github: GitHubClient = {
      resolveCommit: async () => 'b'.repeat(40),
      downloadTarball: async () => ({
        files: [makeFile('apps/chat.ts', CHAT_FILE)],
        skipped: SKIPPED,
      }),
    };
    await processCodeSyncJob(
      {
        db: app.db,
        github,
        embedder: app.embedder,
        retryLimit: 2,
        chunkOptions: { targetTokens: 500, maxTokens: 800, overlapTokens: 80 },
      },
      { repositoryId: repoId, retryCount: 0 },
    );
  }

  beforeEach(async () => {
    await resetDatabase(app);
    const user = await createUser(app, { email: 'admin@example.com', role: 'admin', password: 'Password123!' });
    userId = user.id;
    const loginRes = await login(app, 'admin@example.com', 'Password123!');
    token = loginRes.body.accessToken!;

    const kbRes = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: {
        name: '代码库',
        type: 'code',
        code: { repoUrl: 'https://github.com/acme/chat' },
      },
    });
    expect(kbRes.statusCode).toBe(201);
    codeKbId = kbRes.json().id as string;
    repoId = (await app.db.select().from(codeRepositories))[0]!.id;
    await syncSampleCode();

    // A document knowledge base for mixed search.
    const [docKb] = await app.db
      .insert(knowledgeBases)
      .values({ name: '文档库', createdBy: userId })
      .returning();
    docKbId = docKb!.id;
    const [doc] = await app.db
      .insert(documents)
      .values({
        kbId: docKbId,
        filename: '生物.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: randomUUID(),
        storagePath: `/tmp/${randomUUID()}.pdf`,
        status: 'ready',
        chunkCount: 1,
        uploadedBy: userId,
      })
      .returning();
    const [embedding] = await app.embedder.embed(['光合作用是植物将光能转化为化学能的过程']);
    await app.db.insert(chunks).values({
      documentId: doc!.id,
      kbId: docKbId,
      chunkIndex: 0,
      content: '光合作用是植物将光能转化为化学能的过程',
      contentTsv: sql`to_tsvector('simple', ${segmentForTsv('光合作用是植物将光能转化为化学能的过程')})`,
      tokenCount: 10,
      page: 2,
      headingPath: '第一章 > 1.1',
      embedding: embedding!,
    });
  });

  async function search(payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/api/retrieval/search',
      headers: bearer(token),
      payload,
    });
  }

  it('returns code metadata and hits identifiers through the sparse path', async () => {
    const res = await search({ query: 'createUniqueSymbol', kbIds: [codeKbId], topK: 6 });
    expect(res.statusCode).toBe(200);
    const results = res.json().results as Array<Record<string, unknown>>;
    const hit = results.find((r) => r.documentName === 'apps/chat.ts');
    expect(hit).toMatchObject({
      sourceType: 'github',
      language: 'typescript',
      symbolName: 'createUniqueSymbol',
      symbolKind: 'function',
      startLine: 1,
      endLine: 3,
    });
    expect(hit?.sparseRank).not.toBeNull();
    expect(hit?.rrfScore).toBeGreaterThan(3 / 61);

    const chinese = await search({ query: 'executeJob 方法做什么', kbIds: [codeKbId], topK: 6 });
    const execHit = (chinese.json().results as Array<Record<string, unknown>>).find(
      (r) => r.symbolName === 'executeJob',
    );
    expect(execHit).toBeDefined();
    expect(execHit?.headingPath).toBe('Runner > executeJob');
    expect((chinese.json().results as Array<Record<string, unknown>>)[0]?.symbolName).toBe(
      'executeJob',
    );
  });

  it('keeps document results backward compatible and supports mixed knowledge bases', async () => {
    const doc = await search({ query: '光合作用', kbIds: [docKbId], topK: 6 });
    const docResults = doc.json().results as Array<Record<string, unknown>>;
    expect(docResults[0]).toMatchObject({
      documentName: '生物.pdf',
      sourceType: 'upload',
      page: 2,
      startLine: null,
      endLine: null,
      language: null,
      symbolName: null,
    });

    const mixed = await search({ query: 'createUniqueSymbol', kbIds: [docKbId, codeKbId], topK: 6 });
    const sources = new Set((mixed.json().results as Array<Record<string, unknown>>).map((r) => r.sourceType));
    expect(sources.has('github')).toBe(true);
  });

  it('streams and persists code citations with line ranges', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: {
        kbIds: [codeKbId],
        messages: uiMessages('createUniqueSymbol 在哪里定义'),
      },
    });
    expect(res.statusCode).toBe(200);
    const chunksList = parseUiStream(res.body);
    expect(chunksList.some((c) => c.type === 'tool-input-start' && c.toolName === RETRIEVAL_TOOL_NAME)).toBe(true);
    const text = chunksList
      .filter((c) => c.type === 'text-delta')
      .map((c) => String(c.delta ?? ''))
      .join('');
    expect(text).toContain('[1]');

    const citationChunk = chunksList.find((c) => c.type === 'data-citations');
    const streamed = (citationChunk?.data as { citations: Array<Record<string, unknown>> }).citations;
    expect(streamed[0]).toMatchObject({
      documentName: 'apps/chat.ts',
      headingPath: 'createUniqueSymbol',
      startLine: 1,
      endLine: 3,
    });

    const conversationId = res.headers['x-conversation-id'] as string;
    const rows = await app.db.select().from(citations);
    expect(rows[0]).toMatchObject({ documentName: 'apps/chat.ts', startLine: 1, endLine: 3 });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    const assistant = (detail.json().messages as Array<Record<string, unknown>>).find(
      (m) => m.role === 'assistant',
    );
    const detailCitations = assistant?.citations as Array<Record<string, unknown>>;
    expect(detailCitations[0]).toMatchObject({ startLine: 1, endLine: 3 });

    const docs = await app.db.select().from(documents).where(eq(documents.kbId, codeKbId));
    expect(docs[0]?.sourceType).toBe('github');
  });
});
