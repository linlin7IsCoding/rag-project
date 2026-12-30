import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { UIMessage, UIMessageChunk } from 'ai';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { chunks, citations, conversations, documents, knowledgeBases, messages } from '../src/db/schema.js';
import { CitationRegistry } from '../src/modules/chat/citation-registry.js';
import { ScriptedFakeChatModel, type FakeModelStep } from '../src/modules/chat/model.js';
import { EMPTY_TOOL_RESULT, NOT_FOUND_MESSAGE, TOOL_LIMIT_MESSAGE } from '../src/modules/chat/prompt.js';
import { RETRIEVAL_TOOL_NAME } from '../src/modules/chat/retrieval-tool.js';
import { createChatStream } from '../src/modules/chat/service.js';
import { segmentForTsv } from '../src/modules/ingestion/jieba.js';
import { createTestApp, resetDatabase } from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

interface ParsedChunk {
  type: string;
  [key: string]: unknown;
}

function parseUiStream(body: string): ParsedChunk[] {
  const out: ParsedChunk[] = [];
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    out.push(JSON.parse(payload) as ParsedChunk);
  }
  return out;
}

function streamText(chunksList: ParsedChunk[]): string {
  return chunksList
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => String(chunk.delta ?? ''))
    .join('');
}

function uiMessages(entries: Array<{ role: 'user' | 'assistant'; text: string }>) {
  return entries.map((entry, index) => ({
    id: `ui-${index}`,
    role: entry.role,
    parts: [{ type: 'text', text: entry.text }],
  }));
}

describe('US3 chat streaming', () => {
  let app: FastifyInstance;
  let modelFactory: () => BaseChatModel;
  let modelCalls = 0;

  beforeAll(async () => {
    modelFactory = () => new ScriptedFakeChatModel();
    app = await createTestApp({
      chatModel: () => {
        modelCalls += 1;
        return modelFactory();
      },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    modelFactory = () => new ScriptedFakeChatModel();
    modelCalls = 0;
  });

  async function createMember(email = 'member@example.com') {
    const user = await createUser(app, { email, password: 'Password123!' });
    const { body } = await login(app, email, 'Password123!');
    if (!body.accessToken) throw new Error('login failed');
    return { user, token: body.accessToken };
  }

  async function seedKnowledgeBase(
    userId: string,
    kbName: string,
    doc: { filename: string; status: string; chunks: Array<{ content: string; page?: number; headingPath?: string }> },
  ) {
    const [kb] = await app.db
      .insert(knowledgeBases)
      .values({ name: kbName, createdBy: userId })
      .returning();
    if (!kb) throw new Error('failed to create kb');
    const [docRow] = await app.db
      .insert(documents)
      .values({
        kbId: kb.id,
        filename: doc.filename,
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: randomUUID(),
        storagePath: `/tmp/${randomUUID()}.pdf`,
        status: doc.status,
        chunkCount: doc.chunks.length,
        uploadedBy: userId,
      })
      .returning();
    if (!docRow) throw new Error('failed to create document');

    if (doc.chunks.length > 0) {
      const embeddings = await app.embedder.embed(doc.chunks.map((chunk) => chunk.content));
      await app.db.insert(chunks).values(
        doc.chunks.map((chunk, index) => ({
          documentId: docRow.id,
          kbId: kb.id,
          chunkIndex: index,
          content: chunk.content,
          contentTsv: sql`to_tsvector('simple', ${segmentForTsv(chunk.content)})`,
          tokenCount: 10,
          page: chunk.page ?? null,
          headingPath: chunk.headingPath ?? null,
          embedding: embeddings[index]!,
        })),
      );
    }
    return { kb, doc: docRow };
  }

  async function postChat(
    token: string,
    body: { kbIds?: string[]; messages: unknown[]; conversationId?: string | null },
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: body,
    });
    const chunksList = res.statusCode === 200 ? parseUiStream(res.body) : [];
    return {
      res,
      chunks: chunksList,
      conversationId: res.headers['x-conversation-id'] as string | undefined,
    };
  }

  it('requires authentication and validates the request body', async () => {
    const { token } = await createMember();
    const kbId = randomUUID();

    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { kbIds: [kbId], messages: uiMessages([{ role: 'user', text: '你好' }]) },
    });
    expect(unauthenticated.statusCode).toBe(401);

    // Omitting kbIds (or passing an empty list) is valid and defaults to all knowledge bases;
    // with none present it falls back to the fixed notice instead of a 400.
    const defaultScope = await postChat(token, {
      messages: uiMessages([{ role: 'user', text: '你好' }]),
    });
    expect(defaultScope.res.statusCode).toBe(200);
    expect(streamText(defaultScope.chunks)).toBe(NOT_FOUND_MESSAGE);

    const empty = await postChat(token, {
      kbIds: [kbId],
      messages: uiMessages([{ role: 'user', text: '   ' }]),
    });
    expect(empty.res.statusCode).toBe(400);
    expect(empty.res.json().error.message).toBe('问题不能为空');

    const tooLong = await postChat(token, {
      kbIds: [kbId],
      messages: uiMessages([{ role: 'user', text: '问'.repeat(2001) }]),
    });
    expect(tooLong.res.statusCode).toBe(400);

    const noUserMessage = await postChat(token, {
      kbIds: [kbId],
      messages: uiMessages([{ role: 'assistant', text: '先前的回答' }]),
    });
    expect(noUserMessage.res.statusCode).toBe(400);
  });

  it('streams tool progress, answer with citation and persists messages and citations', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '生物知识库', {
      filename: '生物.pdf',
      status: 'ready',
      chunks: [
        {
          content: '光合作用是植物将光能转化为化学能的过程',
          page: 2,
          headingPath: '第一章 > 1.1 光合作用',
        },
        { content: '量子力学描述微观粒子的运动规律', page: 3 },
      ],
    });

    const { res, chunks: streamChunks, conversationId } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '光合作用是什么' }]),
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(conversationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const start = streamChunks.find((chunk) => chunk.type === 'start');
    expect(typeof start?.messageId).toBe('string');

    const toolStart = streamChunks.find((chunk) => chunk.type === 'tool-input-start');
    expect(toolStart?.toolName).toBe(RETRIEVAL_TOOL_NAME);
    const toolInput = streamChunks.find((chunk) => chunk.type === 'tool-input-available');
    expect(toolInput?.input).toEqual({ query: '光合作用是什么' });
    const toolOutput = streamChunks.find((chunk) => chunk.type === 'tool-output-available');
    expect(String(toolOutput?.output)).toContain('共命中 2 条');
    expect(String(toolOutput?.output)).toContain('《生物.pdf》第 2 页 / 第一章 > 1.1 光合作用');

    const text = streamText(streamChunks);
    expect(text).toContain('[1]');
    expect(text).toContain('根据知识库内容');

    const citationsChunk = streamChunks.find((chunk) => chunk.type === 'data-citations');
    expect(citationsChunk).toBeTruthy();
    const streamedCitations = (citationsChunk!.data as { citations: Array<Record<string, unknown>> })
      .citations;
    // Only the chunk actually cited as [1] in the answer is exposed as a citation.
    expect(streamedCitations).toHaveLength(1);
    expect(streamedCitations[0]).toMatchObject({
      rank: 1,
      documentName: '生物.pdf',
      page: 3,
      headingPath: null,
      score: expect.any(Number),
    });
    expect(streamedCitations.map((c) => c.rank)).toEqual([1]);

    // finish chunk comes after citations
    const finishIndex = streamChunks.findIndex((chunk) => chunk.type === 'finish');
    const citationsIndex = streamChunks.findIndex((chunk) => chunk.type === 'data-citations');
    expect(finishIndex).toBeGreaterThan(citationsIndex);

    const [conv] = await app.db
      .select()
      .from(conversations)
      .where(sql`${conversations.id} = ${conversationId}`);
    expect(conv).toMatchObject({ userId: user.id, title: '光合作用是什么' });

    const messageRows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`)
      .orderBy(messages.createdAt);
    expect(messageRows).toHaveLength(2);
    expect(messageRows[0]).toMatchObject({ role: 'user', content: '光合作用是什么' });
    const assistant = messageRows[1]!;
    expect(assistant).toMatchObject({
      id: start?.messageId,
      role: 'assistant',
      content: text,
      status: 'completed',
      model: 'fake',
      errorMessage: null,
    });
    expect(assistant.promptTokens).not.toBeNull();
    expect(assistant.completionTokens).not.toBeNull();

    const citationRows = await app.db
      .select()
      .from(citations)
      .where(sql`${citations.messageId} = ${assistant.id}`)
      .orderBy(citations.rank);
    expect(citationRows).toHaveLength(1);
    const cited = citationRows[0]!;
    expect(cited).toMatchObject({
      rank: 1,
      documentName: '生物.pdf',
      page: 3,
      headingPath: null,
    });
    expect(cited.snippet).toContain('量子力学');
    expect(cited.chunkId).not.toBeNull();
    expect(cited.score).toBeGreaterThan(0);
  });

  it('defaults to searching all knowledge bases when kbIds is omitted or empty', async () => {
    const { user, token } = await createMember();
    const { kb: kb1 } = await seedKnowledgeBase(user.id, '文档库一', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });
    await seedKnowledgeBase(user.id, '文档库二', {
      filename: 'b.pdf',
      status: 'ready',
      chunks: [{ content: '线粒体是真核细胞进行有氧呼吸的主要场所' }],
    });

    const bodies = [
      { messages: uiMessages([{ role: 'user', text: '有氧呼吸在哪里进行' }]) },
      { kbIds: [], messages: uiMessages([{ role: 'user', text: '有氧呼吸在哪里进行' }]) },
    ];
    for (const body of bodies) {
      modelFactory = () =>
        new ScriptedFakeChatModel({
          steps: [
            { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '有氧呼吸' } }] },
            { text: '线粒体是有氧呼吸的主要场所 [1]' },
          ],
        });
      const { res, chunks: streamChunks } = await postChat(token, body);
      expect(res.statusCode).toBe(200);
      const toolOutput = String(
        streamChunks.find((chunk) => chunk.type === 'tool-output-available')?.output,
      );
      expect(toolOutput).toContain('共命中 2 条');
      expect(toolOutput).toContain('a.pdf');
      expect(toolOutput).toContain('b.pdf');
      expect(streamChunks.some((chunk) => chunk.type === 'data-citations')).toBe(true);
    }

    // Explicit kbIds still narrows retrieval to the requested knowledge base only.
    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [
          { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '有氧呼吸' } }] },
          { text: '线粒体是有氧呼吸的主要场所 [1]' },
        ],
      });
    const scoped = await postChat(token, {
      kbIds: [kb1.id],
      messages: uiMessages([{ role: 'user', text: '有氧呼吸在哪里进行' }]),
    });
    const scopedOutput = String(
      scoped.chunks.find((chunk) => chunk.type === 'tool-output-available')?.output,
    );
    expect(scopedOutput).toContain('共命中 1 条');
    expect(scopedOutput).toContain('a.pdf');
    expect(scopedOutput).not.toContain('b.pdf');
  });

  it('emits and persists no citations when the answer references no [n] markers', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程', page: 1 }],
    });

    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [
          { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '光合作用' } }] },
          { text: '抱歉，知识库中没有可用信息。', chunkSize: 4 },
        ],
      });

    const { res, chunks: streamChunks, conversationId } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '光合作用' }]),
    });
    expect(res.statusCode).toBe(200);
    expect(streamChunks.some((chunk) => chunk.type === 'tool-output-available')).toBe(true);
    expect(streamChunks.some((chunk) => chunk.type === 'data-citations')).toBe(false);
    expect(streamText(streamChunks)).toBe('抱歉，知识库中没有可用信息。');

    const assistant = (
      await app.db
        .select()
        .from(messages)
        .where(sql`${messages.conversationId} = ${conversationId}`)
        .orderBy(messages.createdAt)
    ).at(-1)!;
    expect(assistant.status).toBe('completed');
    expect(await app.db.select().from(citations)).toHaveLength(0);
  });

  it('reuses existing conversation id and rejects conversations owned by others', async () => {
    const alice = await createMember('alice@example.com');
    const bob = await createMember('bob@example.com');
    const { kb } = await seedKnowledgeBase(alice.user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    const first = await postChat(alice.token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '光合作用是什么' }]),
    });
    expect(first.res.statusCode).toBe(200);
    const conversationId = first.conversationId!;

    const second = await postChat(alice.token, {
      kbIds: [kb.id],
      conversationId,
      messages: uiMessages([
        { role: 'user', text: '光合作用是什么' },
        { role: 'assistant', text: streamText(first.chunks) },
        { role: 'user', text: '它在哪里发生' },
      ]),
    });
    expect(second.res.statusCode).toBe(200);
    expect(second.conversationId).toBe(conversationId);

    const rows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`);
    expect(rows).toHaveLength(4);

    const convs = await app.db
      .select()
      .from(conversations)
      .where(sql`${conversations.id} = ${conversationId}`);
    expect(convs).toHaveLength(1);
    expect(convs[0]!.title).toBe('光合作用是什么');

    const forbidden = await postChat(bob.token, {
      kbIds: [kb.id],
      conversationId,
      messages: uiMessages([{ role: 'user', text: '继续提问' }]),
    });
    expect(forbidden.res.statusCode).toBe(404);

    const missing = await postChat(alice.token, {
      kbIds: [kb.id],
      conversationId: randomUUID(),
      messages: uiMessages([{ role: 'user', text: '继续提问' }]),
    });
    expect(missing.res.statusCode).toBe(404);
  });

  it('passes only the latest history window to the model', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    const seen: string[][] = [];
    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [{ text: '好的 [1]' }],
        onInvocation: (lcMessages) => {
          seen.push(lcMessages.map((message) => `${message.getType()}:${String(message.content)}`));
        },
      });

    const history = uiMessages(
      Array.from({ length: 12 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        text: `消息${index}`,
      })),
    );

    const { res } = await postChat(token, {
      kbIds: [kb.id],
      messages: [...history, ...uiMessages([{ role: 'user', text: '最新问题' }])],
    });
    expect(res.statusCode).toBe(200);

    expect(seen).toHaveLength(1);
    const sent = seen[0]!;
    const historyLines = sent.filter((line) => line.includes('消息'));
    expect(historyLines).toHaveLength(env.HISTORY_WINDOW - 1);
    expect(sent.some((line) => line.includes('消息2'))).toBe(false);
    expect(sent.some((line) => line.includes('消息3'))).toBe(true);
    expect(sent.some((line) => line.includes('最新问题'))).toBe(true);
  });

  it('dedupes repeated chunks across multiple searches and keeps global numbering', async () => {
    const { user, token } = await createMember();
    const contentA = '光合作用是植物将光能转化为化学能的过程';
    const contentB = '量子力学描述微观粒子的运动规律';
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: contentA }, { content: contentB }],
    });

    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [
          { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: contentA } }] },
          { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: contentB } }] },
          { text: '综合两次检索 [1] [2]' },
        ],
      });

    const { res, chunks: streamChunks } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '对比一下' }]),
    });
    expect(res.statusCode).toBe(200);

    const outputs = streamChunks
      .filter((chunk) => chunk.type === 'tool-output-available')
      .map((chunk) => String(chunk.output));
    expect(outputs).toHaveLength(2);

    // First search: contentA chunk is [1], contentB chunk is [2].
    const firstOutput = outputs[0]!;
    expect(firstOutput).toMatch(/\[1\] 来源：《a\.pdf》\n光合作用是植物/);
    expect(firstOutput).toMatch(/\[2\] 来源：《a\.pdf》\n量子力学/);

    // Second search: dense order flips, but ranks stay bound to chunk ids.
    const secondOutput = outputs[1]!;
    expect(secondOutput).toMatch(/\[2\] 来源：《a\.pdf》\n量子力学/);
    expect(secondOutput).toMatch(/\[1\] 来源：《a\.pdf》\n光合作用是植物/);

    const citationsChunk = streamChunks.find((chunk) => chunk.type === 'data-citations');
    const streamed = (citationsChunk!.data as { citations: Array<{ rank: number; chunkId: string }> })
      .citations;
    expect(streamed.map((c) => c.rank)).toEqual([1, 2]);
    expect(new Set(streamed.map((c) => c.chunkId)).size).toBe(2);

    const assistant = (
      await app.db
        .select()
        .from(messages)
        .where(sql`${messages.conversationId} = ${(await app.db.select().from(conversations))[0]!.id}`)
        .orderBy(messages.createdAt)
    ).at(-1)!;
    const citationRows = await app.db
      .select()
      .from(citations)
      .where(sql`${citations.messageId} = ${assistant.id}`);
    expect(citationRows).toHaveLength(2);
  });

  it('registers unique ranks in the citation registry', () => {
    const registry = new CitationRegistry();
    const base = {
      documentId: randomUUID(),
      documentName: 'a.pdf',
      page: null,
      headingPath: null,
      content: 'x'.repeat(400),
      denseRank: 1,
      sparseRank: null,
      rrfScore: 0.5,
      sourceType: 'upload' as const,
      startLine: null,
      endLine: null,
      language: null,
      symbolName: null,
      symbolKind: null,
    };
    const first = registry.register({ ...base, chunkId: 'c1' });
    const second = registry.register({ ...base, chunkId: 'c2' });
    const again = registry.register({ ...base, chunkId: 'c1' });
    const third = registry.register({ ...base, chunkId: 'c3' });
    expect([first.rank, second.rank, again.rank, third.rank]).toEqual([1, 2, 1, 3]);
    expect(registry.size).toBe(3);
    expect(first.snippet).toHaveLength(300);

    expect(registry.referencedIn('没有引用').map((c) => c.rank)).toEqual([]);
    expect(registry.referencedIn('先看 [2]，再看 [2] 和 [9]').map((c) => c.rank)).toEqual([2]);
    expect(registry.referencedIn('[3] 与 [1]').map((c) => c.rank)).toEqual([1, 3]);
  });

  it('strips citation markers and produces no citations when the tool finds nothing', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '空库', {
      filename: 'empty.pdf',
      status: 'ready',
      chunks: [],
    });

    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [
          { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '不存在的内容' } }] },
          { text: `没有找到 [1]，也可能是 [2] 的问题`, chunkSize: 3 },
        ],
      });

    const { res, chunks: streamChunks, conversationId } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '随便问问' }]),
    });
    expect(res.statusCode).toBe(200);

    const toolOutput = streamChunks.find((chunk) => chunk.type === 'tool-output-available');
    expect(toolOutput?.output).toBe(EMPTY_TOOL_RESULT);
    expect(streamChunks.some((chunk) => chunk.type === 'data-citations')).toBe(false);

    const text = streamText(streamChunks);
    expect(text).not.toMatch(/\[\d+\]/);
    expect(text.replace(/\s+/g, ' ')).toBe('没有找到 ，也可能是 的问题');

    const citationRows = await app.db.select().from(citations);
    expect(citationRows).toHaveLength(0);

    const assistant = (
      await app.db
        .select()
        .from(messages)
        .where(sql`${messages.conversationId} = ${conversationId}`)
        .orderBy(messages.createdAt)
    ).at(-1)!;
    expect(assistant.content).toBe(text);
  });

  it('returns fixed notice without calling the model when no ready documents exist', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '未就绪库', {
      filename: 'pending.pdf',
      status: 'pending',
      chunks: [{ content: '尚未入库完成的内容' }],
    });

    const { res, chunks: streamChunks, conversationId } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '文档讲了什么' }]),
    });
    expect(res.statusCode).toBe(200);
    expect(modelCalls).toBe(0);
    expect(streamText(streamChunks)).toBe(NOT_FOUND_MESSAGE);
    expect(streamChunks.some((chunk) => chunk.type === 'data-citations')).toBe(false);

    const rows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`)
      .orderBy(messages.createdAt);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      role: 'assistant',
      content: NOT_FOUND_MESSAGE,
      status: 'completed',
    });
  });

  it('caps search tool calls at the configured limit', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    const toolCall: FakeModelStep = {
      toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '光合作用' } }],
    };
    modelFactory = () =>
      new ScriptedFakeChatModel({
        steps: [toolCall, toolCall, toolCall, { text: '基于已有资料回答 [1]' }],
      });

    const { res, chunks: streamChunks } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '光合作用' }]),
    });
    expect(res.statusCode).toBe(200);

    const outputs = streamChunks
      .filter((chunk) => chunk.type === 'tool-output-available')
      .map((chunk) => String(chunk.output));
    expect(outputs).toHaveLength(env.AGENT_MAX_SEARCH_CALLS + 1);
    expect(outputs.slice(0, env.AGENT_MAX_SEARCH_CALLS).every((o) => o.includes('共命中 1 条'))).toBe(
      true,
    );
    expect(outputs.at(-1)).toBe(TOOL_LIMIT_MESSAGE);
    expect(streamText(streamChunks)).toBe('基于已有资料回答 [1]');
  });

  it('maps upstream errors to a friendly error chunk and persists a failed message', async () => {
    const { user, token } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    modelFactory = () => new ScriptedFakeChatModel({ steps: [{ error: 'DeepSeek 401 Unauthorized' }] });

    const { res, chunks: streamChunks, conversationId } = await postChat(token, {
      kbIds: [kb.id],
      messages: uiMessages([{ role: 'user', text: '光合作用' }]),
    });
    expect(res.statusCode).toBe(200);

    const errorChunk = streamChunks.find((chunk) => chunk.type === 'error');
    expect(errorChunk?.errorText).toBe('AI 服务暂时不可用，请稍后重试');
    expect(res.body).not.toContain('401');

    const rows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`)
      .orderBy(messages.createdAt);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      role: 'assistant',
      status: 'failed',
      errorMessage: 'AI 服务暂时不可用，请稍后重试',
    });
    expect(await app.db.select().from(citations)).toHaveLength(0);
  });

  it('maps agent recursion-limit failures to a clear error without leaking internals', async () => {
    const { user } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    const controller = new AbortController();
    const { conversationId, stream } = await createChatStream(
      {
        db: app.db,
        embedder: app.embedder,
        createModel: () =>
          new ScriptedFakeChatModel({
            steps: [
              { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '光合作用' } }] },
              { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '光合作用' } }] },
              { text: '不会被使用' },
            ],
          }),
        config: {
          topK: env.RETRIEVAL_TOP_K,
          historyWindow: env.HISTORY_WINDOW,
          maxSearchCalls: 5,
          maxCodeReads: env.AGENT_MAX_CODE_READS,
          codeReadMaxLines: env.CODE_READ_MAX_LINES,
          recursionLimit: 4,
          modelName: 'fake',
        },
      },
      {
        userId: user.id,
        conversationId: null,
        kbIds: [kb.id],
        uiMessages: uiMessages([{ role: 'user', text: '光合作用' }]) as unknown as UIMessage[],
        signal: controller.signal,
      },
    );

    const reader = stream.getReader();
    const received: UIMessageChunk[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
    }

    const errorChunk = received.find((chunk) => chunk.type === 'error');
    expect(errorChunk?.errorText).toBe('分析步骤超出上限，请缩小问题范围或稍后重试');
    expect(JSON.stringify(received)).not.toContain('Recursion');

    const rows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`)
      .orderBy(messages.createdAt);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      role: 'assistant',
      status: 'failed',
      errorMessage: '分析步骤超出上限，请缩小问题范围或稍后重试',
    });
  });

  it('persists partial content as interrupted when generation is aborted', async () => {
    const { user } = await createMember();
    const { kb } = await seedKnowledgeBase(user.id, '知识库', {
      filename: 'a.pdf',
      status: 'ready',
      chunks: [{ content: '光合作用是植物将光能转化为化学能的过程' }],
    });

    const controller = new AbortController();
    const fullText = '根据知识库内容：光合作用是植物将光能转化为化学能的过程 [1]';
    const { conversationId, stream } = await createChatStream(
      {
        db: app.db,
        embedder: app.embedder,
        createModel: () =>
          new ScriptedFakeChatModel({
            steps: [
              { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query: '光合作用' } }] },
              { text: fullText, chunkSize: 2, delayMs: 15 },
            ],
          }),
        config: {
          topK: env.RETRIEVAL_TOP_K,
          historyWindow: env.HISTORY_WINDOW,
          maxSearchCalls: env.AGENT_MAX_SEARCH_CALLS,
          maxCodeReads: env.AGENT_MAX_CODE_READS,
          codeReadMaxLines: env.CODE_READ_MAX_LINES,
          recursionLimit: env.AGENT_RECURSION_LIMIT,
          modelName: 'fake',
        },
      },
      {
        userId: user.id,
        conversationId: null,
        kbIds: [kb.id],
        uiMessages: uiMessages([{ role: 'user', text: '光合作用' }]) as unknown as UIMessage[],
        signal: controller.signal,
      },
    );

    const reader = stream.getReader();
    const received: UIMessageChunk[] = [];
    let textDeltas = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
      if (value.type === 'text-delta') {
        textDeltas += 1;
        if (textDeltas === 1) controller.abort();
      }
    }

    expect(received.some((chunk) => chunk.type === 'text-delta')).toBe(true);

    const rows = await app.db
      .select()
      .from(messages)
      .where(sql`${messages.conversationId} = ${conversationId}`)
      .orderBy(messages.createdAt);
    expect(rows).toHaveLength(2);
    const assistant = rows[1]!;
    expect(assistant.status).toBe('interrupted');
    expect(assistant.content.length).toBeGreaterThan(0);
    expect(assistant.content.length).toBeLessThan(fullText.length);
    expect(fullText.startsWith(assistant.content)).toBe(true);
  });
});
