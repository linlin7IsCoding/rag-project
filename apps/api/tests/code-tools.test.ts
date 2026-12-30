import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { codeRepositories, knowledgeBases } from '../src/db/schema.js';
import { CitationRegistry } from '../src/modules/chat/citation-registry.js';
import {
  CODE_TOOL_LIMIT_MESSAGE,
  createCodeTools,
  FIND_CODE_REFERENCES_TOOL_NAME,
  READ_CODE_FILE_TOOL_NAME,
} from '../src/modules/chat/code-tools.js';
import { ScriptedFakeChatModel, type FakeModelStep } from '../src/modules/chat/model.js';
import { languageForPath, type AcceptedCodeFile } from '../src/modules/code/file-filter.js';
import type { GitHubClient } from '../src/modules/code/github-client.js';
import { processCodeSyncJob } from '../src/modules/code/sync-service.js';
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

const SKIPPED = { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 };

const CHAT_FILE = `export function createUniqueSymbol(input: string): string {
  return input.trim();
}

export class Runner {
  executeJob(value: number): number {
    return value + 1;
  }
}
`;

const CONSUMER_FILE = `import { createUniqueSymbol } from './chat.js';

export function handle(value: string): string {
  return createUniqueSymbol(value);
}
`;

const LONG_FILE = Array.from(
  { length: 12 },
  (_, i) => (i === 2 ? 'export function longFn() {' : i === 10 ? '}' : `  const line${i} = ${i};`),
).join('\n');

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

describe('US3 code agent tools', () => {
  let app: FastifyInstance;
  let token: string;
  let codeKbId: string;
  let secondCodeKbId: string;
  let docKbId: string;
  let modelSteps: FakeModelStep[] = [];
  const modelOptions = { chunkSize: 100 };

  beforeAll(async () => {
    app = await createTestApp({
      jobQueue: createRecordingQueue(),
      codeSyncQueue: createRecordingCodeSyncQueue(),
      chatModel: () =>
        new ScriptedFakeChatModel({ ...modelOptions, steps: modelSteps }) as unknown as BaseChatModel,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  async function syncFiles(kbId: string, files: AcceptedCodeFile[]): Promise<void> {
    const [repo] = await app.db
      .select()
      .from(codeRepositories)
      .where(eq(codeRepositories.kbId, kbId));
    const github: GitHubClient = {
      resolveCommit: async () => 'c'.repeat(40),
      downloadTarball: async () => ({ files, skipped: SKIPPED }),
    };
    await processCodeSyncJob(
      {
        db: app.db,
        github,
        embedder: app.embedder,
        retryLimit: 2,
        chunkOptions: { targetTokens: 500, maxTokens: 800, overlapTokens: 80 },
      },
      { repositoryId: repo!.id, retryCount: 0 },
    );
  }

  async function createCodeKb(name: string, repoUrl: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/knowledge-bases',
      headers: bearer(token),
      payload: { name, type: 'code', code: { repoUrl } },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  beforeEach(async () => {
    await resetDatabase(app);
    modelSteps = [];
    const user = await createUser(app, { email: 'admin@example.com', role: 'admin', password: 'Password123!' });
    const loginRes = await login(app, 'admin@example.com', 'Password123!');
    token = loginRes.body.accessToken!;

    codeKbId = await createCodeKb('主代码库', 'https://github.com/acme/chat');
    await syncFiles(codeKbId, [
      makeFile('apps/chat.ts', CHAT_FILE),
      makeFile('apps/consumer.ts', CONSUMER_FILE),
      makeFile('apps/long.ts', LONG_FILE),
    ]);
    secondCodeKbId = await createCodeKb('副本代码库', 'https://github.com/acme/chat-copy');
    await syncFiles(secondCodeKbId, [makeFile('apps/chat.ts', 'export const other = 1;\n')]);

    const [docKb] = await app.db
      .insert(knowledgeBases)
      .values({ name: '文档库', createdBy: user.id })
      .returning();
    docKbId = docKb!.id;
  });

  function buildTools(kbIds: string[], options: { maxCalls?: number; maxReadLines?: number } = {}) {
    const registry = new CitationRegistry();
    const tools = createCodeTools({
      db: app.db,
      kbIds,
      maxCalls: options.maxCalls ?? 4,
      maxReadLines: options.maxReadLines ?? 200,
      registry,
    });
    return {
      registry,
      readCodeFile: tools[0] as StructuredToolInterface,
      findCodeReferences: tools[1] as StructuredToolInterface,
    };
  }

  it('reads full files and line ranges with numbered lines and citation registration', async () => {
    const { registry, readCodeFile } = buildTools([codeKbId]);

    const full = String(await readCodeFile.invoke({ path: 'apps/chat.ts' }));
    expect(full).toContain('文件：apps/chat.ts（acme/chat，共 9 行）');
    expect(full).toContain('1: export function createUniqueSymbol(input: string): string {');
    expect(full).toContain('可引用片段：');
    expect(full).toContain('[1] 来源：apps/chat.ts:1-3 · function createUniqueSymbol');
    expect(registry.citations[0]).toMatchObject({
      documentName: 'apps/chat.ts',
      startLine: 1,
      endLine: 3,
    });

    const range = String(await readCodeFile.invoke({ path: './apps/chat.ts', startLine: 5, endLine: 8 }));
    expect(range).toContain('5: export class Runner {');
    expect(range).toContain('8:   }');
    expect(range).not.toContain('1: export function');
  });

  it('returns an outline for long files and truncates oversized ranges', async () => {
    const { readCodeFile } = buildTools([codeKbId], { maxReadLines: 5 });

    const outline = String(await readCodeFile.invoke({ path: 'apps/long.ts' }));
    expect(outline).toContain('文件超过 5 行');
    expect(outline).toContain('L3-11 function longFn');

    const truncated = String(
      await readCodeFile.invoke({ path: 'apps/long.ts', startLine: 2, endLine: 12 }),
    );
    expect(truncated).toContain('6: '); // 2..6 inclusive = 5 lines
    expect(truncated).not.toContain('7: ');
    expect(truncated).toContain('已截断到第 6 行');

    const wholeShort = String(await readCodeFile.invoke({ path: 'apps/chat.ts', startLine: 1 }));
    expect(wholeShort).toContain('5: ');
    expect(wholeShort).toContain('已截断到第 5 行');
  });

  it('reports missing files and resolves ambiguity across repositories', async () => {
    const single = buildTools([codeKbId]);
    expect(String(await single.readCodeFile.invoke({ path: 'nope.ts' }))).toContain('未找到文件');
    expect(String(await single.readCodeFile.invoke({ path: '../secret.ts' }))).toContain('未找到文件');

    const multi = buildTools([codeKbId, secondCodeKbId]);
    const ambiguous = String(await multi.readCodeFile.invoke({ path: 'apps/chat.ts' }));
    expect(ambiguous).toContain('在多个仓库中存在');
    expect(ambiguous).toContain('acme/chat');
    expect(ambiguous).toContain('acme/chat-copy');

    const chosen = String(
      await multi.readCodeFile.invoke({ path: 'apps/chat.ts', repository: 'acme/chat-copy' }),
    );
    expect(chosen).toContain('文件：apps/chat.ts（acme/chat-copy，共 1 行）');
    const byKbName = String(
      await multi.readCodeFile.invoke({ path: 'apps/chat.ts', repository: '主代码库' }),
    );
    expect(byKbName).toContain('acme/chat，');
  });

  it('only exposes files and symbols from the selected knowledge bases', async () => {
    await syncFiles(secondCodeKbId, [
      makeFile('apps/chat.ts', 'export const other = 1;\n'),
      makeFile(
        'apps/only-in-copy.ts',
        'export function createUniqueSymbol() {\n  return "copy";\n}\n\ncreateUniqueSymbol();\n',
      ),
    ]);

    const { readCodeFile, findCodeReferences } = buildTools([codeKbId]);
    expect(String(await readCodeFile.invoke({ path: 'apps/only-in-copy.ts' }))).toContain(
      '未找到文件',
    );
    const refs = String(await findCodeReferences.invoke({ symbol: 'createUniqueSymbol' }));
    expect(refs).toContain('apps/chat.ts');
    expect(refs).not.toContain('only-in-copy');
  });

  it('enforces the shared code tool budget', async () => {
    const { readCodeFile, findCodeReferences } = buildTools([codeKbId], { maxCalls: 1 });
    await readCodeFile.invoke({ path: 'apps/chat.ts' });
    expect(String(await readCodeFile.invoke({ path: 'apps/chat.ts' }))).toBe(CODE_TOOL_LIMIT_MESSAGE);
    expect(String(await findCodeReferences.invoke({ symbol: 'createUniqueSymbol' }))).toBe(
      CODE_TOOL_LIMIT_MESSAGE,
    );
  });

  it('finds symbol definitions and usages with context and citations', async () => {
    const { registry, findCodeReferences } = buildTools([codeKbId]);

    const result = String(await findCodeReferences.invoke({ symbol: 'createUniqueSymbol' }));
    expect(result).toContain('符号 createUniqueSymbol：定义 1 处，使用 2 处');
    expect(result).toContain('定义：');
    expect(result).toMatch(/- \[\d+\] apps\/chat\.ts:1-3 · function createUniqueSymbol/);
    expect(result).toContain('使用位置：');
    expect(result).toContain('apps/consumer.ts:4');
    expect(result).toContain('4:   return createUniqueSymbol(value);');
    expect(registry.citations.map((c) => c.documentName)).toEqual([
      'apps/chat.ts',
      'apps/consumer.ts',
      'apps/consumer.ts',
    ]);

    const qualified = String(await findCodeReferences.invoke({ symbol: 'Runner.executeJob' }));
    expect(qualified).toContain('method Runner.executeJob');
    expect(qualified).toContain('apps/chat.ts:6-8');

    expect(String(await findCodeReferences.invoke({ symbol: 'not a symbol' }))).toContain('不合法');
    expect(String(await findCodeReferences.invoke({ symbol: 'doesNotExist' }))).toContain(
      '未找到符号',
    );
  });

  it('runs code tools through the chat agent and streams line-range citations', async () => {
    modelSteps = [
      {
        toolCalls: [
          { name: FIND_CODE_REFERENCES_TOOL_NAME, args: { symbol: 'createUniqueSymbol' } },
        ],
      },
      {
        text: 'createUniqueSymbol 定义在 apps/chat.ts 第 1-3 行，并在 apps/consumer.ts 第 4 行被调用 [1][2]。',
      },
    ];

    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: { kbIds: [codeKbId], messages: uiMessages('createUniqueSymbol 在哪定义、被谁调用？') },
    });
    expect(res.statusCode).toBe(200);
    const stream = parseUiStream(res.body);
    const toolStart = stream.find((c) => c.type === 'tool-input-start');
    expect(toolStart?.toolName).toBe(FIND_CODE_REFERENCES_TOOL_NAME);
    const toolOutput = stream.find((c) => c.type === 'tool-output-available');
    expect(String(toolOutput?.output)).toContain('apps/consumer.ts:4');

    const citationsChunk = stream.find((c) => c.type === 'data-citations');
    const citationsList = (citationsChunk?.data as { citations: Array<Record<string, unknown>> })
      .citations;
    expect(citationsList).toHaveLength(2);
    expect(citationsList[0]).toMatchObject({
      documentName: 'apps/chat.ts',
      startLine: 1,
      endLine: 3,
    });
    expect(citationsList[1]).toMatchObject({ documentName: 'apps/consumer.ts' });
    expect(typeof citationsList[1]?.startLine).toBe('number');
  });

  it('supports read_code_file through the chat agent and keeps doc-only chats on the retrieval tool', async () => {
    modelSteps = [
      { toolCalls: [{ name: READ_CODE_FILE_TOOL_NAME, args: { path: 'apps/chat.ts', startLine: 5, endLine: 10 } }] },
      { text: 'Runner 类见 apps/chat.ts:5-10 [1][2]。' },
    ];
    const codeRes = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: { kbIds: [codeKbId], messages: uiMessages('Runner 类怎么实现？') },
    });
    const codeStream = parseUiStream(codeRes.body);
    expect(codeStream.find((c) => c.type === 'tool-input-start')?.toolName).toBe(
      READ_CODE_FILE_TOOL_NAME,
    );
    const readCitations = (
      codeStream.find((c) => c.type === 'data-citations')?.data as {
        citations: Array<Record<string, unknown>>;
      }
    ).citations;
    expect(readCitations[0]).toMatchObject({ documentName: 'apps/chat.ts', startLine: 5, endLine: 5 });
    expect(readCitations[1]).toMatchObject({ documentName: 'apps/chat.ts', startLine: 6, endLine: 8 });

    // Document-only knowledge base: the agent uses only the retrieval tool (default scripted flow).
    modelSteps = [];
    const docRes = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: { kbIds: [docKbId], messages: uiMessages('随便问点什么') },
    });
    const docStream = parseUiStream(docRes.body);
    const toolStarts = docStream.filter((c) => c.type === 'tool-input-start');
    expect(toolStarts.every((c) => c.toolName === 'search_knowledge_base')).toBe(true);
    // No ready documents in docKb → fixed not-found message, no citations.
    expect(docStream.some((c) => c.type === 'data-citations')).toBe(false);
  });
});

