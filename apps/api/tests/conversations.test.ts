import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunks, citations, conversations, documents, knowledgeBases, messages } from '../src/db/schema.js';
import { ScriptedFakeChatModel } from '../src/modules/chat/model.js';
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

function streamText(list: ParsedChunk[]): string {
  return list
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

describe('US4 conversations history', () => {
  let app: FastifyInstance;
  let modelFactory: () => BaseChatModel;

  beforeAll(async () => {
    modelFactory = () => new ScriptedFakeChatModel();
    app = await createTestApp({ chatModel: () => modelFactory() });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
    modelFactory = () => new ScriptedFakeChatModel();
  });

  async function createMember(email: string) {
    const user = await createUser(app, { email, password: 'Password123!' });
    const { body } = await login(app, email, 'Password123!');
    if (!body.accessToken) throw new Error('login failed');
    return { user, token: body.accessToken };
  }

  async function seedKnowledgeBase(
    userId: string,
    kbName: string,
    chunksInput: Array<{ content: string; page?: number; headingPath?: string }>,
  ) {
    const [kb] = await app.db
      .insert(knowledgeBases)
      .values({ name: kbName, createdBy: userId })
      .returning();
    if (!kb) throw new Error('failed to create kb');
    const [doc] = await app.db
      .insert(documents)
      .values({
        kbId: kb.id,
        filename: '生物.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
        contentHash: randomUUID(),
        storagePath: `${randomUUID()}.pdf`,
        status: 'ready',
        chunkCount: chunksInput.length,
        uploadedBy: userId,
      })
      .returning();
    if (!doc) throw new Error('failed to create document');
    const embeddings = await app.embedder.embed(chunksInput.map((chunk) => chunk.content));
    await app.db.insert(chunks).values(
      chunksInput.map((chunk, index) => ({
        documentId: doc.id,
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
    return { kb, doc };
  }

  async function postChat(
    token: string,
    body: { kbIds: string[]; messages: unknown[]; conversationId?: string | null },
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: bearer(token),
      payload: body,
    });
    const streamChunks = res.statusCode === 200 ? parseUiStream(res.body) : [];
    return {
      res,
      chunks: streamChunks,
      conversationId: res.headers['x-conversation-id'] as string | undefined,
    };
  }

  async function startConversation(
    token: string,
    kbId: string,
    question = '光合作用是什么',
  ): Promise<{ conversationId: string; answer: string }> {
    const result = await postChat(token, {
      kbIds: [kbId],
      messages: uiMessages([{ role: 'user', text: question }]),
    });
    expect(result.res.statusCode).toBe(200);
    return { conversationId: result.conversationId!, answer: streamText(result.chunks) };
  }

  it('requires authentication on all conversation endpoints', async () => {
    const id = randomUUID();
    const requests = [
      { method: 'GET' as const, url: '/api/conversations' },
      { method: 'GET' as const, url: `/api/conversations/${id}` },
      { method: 'PATCH' as const, url: `/api/conversations/${id}`, payload: { title: '新标题' } },
      { method: 'DELETE' as const, url: `/api/conversations/${id}` },
    ];
    for (const request of requests) {
      const res = await app.inject(request);
      expect(res.statusCode).toBe(401);
    }
  });

  it('lists only own conversations ordered by updatedAt desc', async () => {
    const alice = await createMember('alice@example.com');
    const bob = await createMember('bob@example.com');
    const { kb } = await seedKnowledgeBase(alice.user.id, '知识库', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
    ]);
    const { kb: bobKb } = await seedKnowledgeBase(bob.user.id, 'B 的知识库', [
      { content: '量子力学描述微观粒子的运动规律' },
    ]);

    const first = await startConversation(alice.token, kb.id, '第一个问题');
    const second = await startConversation(alice.token, kb.id, '第二个问题');
    await startConversation(bob.token, bobKb.id, 'Bob 的问题');

    // Make the ordering deterministic, then bump the first conversation by sending another turn.
    await app.db
      .update(conversations)
      .set({ updatedAt: new Date('2020-01-01T00:00:00Z') })
      .where(sql`${conversations.id} = ${first.conversationId}`);

    const before = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: bearer(alice.token),
    });
    expect(before.statusCode).toBe(200);
    const beforeList = before.json() as Array<{ id: string; title: string }>;
    expect(beforeList.map((item) => item.id)).toEqual([second.conversationId, first.conversationId]);

    const followUp = await postChat(alice.token, {
      kbIds: [kb.id],
      conversationId: first.conversationId,
      messages: uiMessages([
        { role: 'user', text: '第一个问题' },
        { role: 'assistant', text: first.answer },
        { role: 'user', text: '再问一次' },
      ]),
    });
    expect(followUp.res.statusCode).toBe(200);

    const after = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: bearer(alice.token),
    });
    const afterList = after.json() as Array<{ id: string; title: string }>;
    expect(afterList.map((item) => item.id)).toEqual([first.conversationId, second.conversationId]);
    expect(afterList.every((item) => item.title !== 'Bob 的问题')).toBe(true);
  });

  it('returns conversation detail with ordered messages and citation snapshots', async () => {
    const { user, token } = await createMember('alice@example.com');
    const { kb } = await seedKnowledgeBase(user.id, '生物知识库', [
      {
        content: '光合作用是植物将光能转化为化学能的过程',
        page: 2,
        headingPath: '第一章 > 1.1 光合作用',
      },
    ]);
    const { conversationId, answer } = await startConversation(token, kb.id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    expect(res.statusCode).toBe(200);
    const detail = res.json() as {
      id: string;
      title: string;
      createdAt: string;
      updatedAt: string;
      messages: Array<{
        id: string;
        role: string;
        content: string;
        status: string;
        model: string | null;
        errorMessage: string | null;
        citations: Array<Record<string, unknown>>;
        createdAt: string;
      }>;
    };

    expect(detail).toMatchObject({
      id: conversationId,
      title: '光合作用是什么',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[0]).toMatchObject({
      role: 'user',
      content: '光合作用是什么',
      status: 'completed',
      citations: [],
    });
    const assistant = detail.messages[1]!;
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: answer,
      status: 'completed',
      model: 'fake',
      errorMessage: null,
    });
    expect(assistant.citations).toHaveLength(1);
    expect(assistant.citations[0]).toMatchObject({
      rank: 1,
      documentName: '生物.pdf',
      page: 2,
      headingPath: '第一章 > 1.1 光合作用',
      snippet: expect.stringContaining('光合作用'),
      score: expect.any(Number),
    });
    expect(assistant.citations[0]!.chunkId).toEqual(expect.any(String));
    expect(assistant.citations[0]!.documentId).toEqual(expect.any(String));
  });

  it('returns 404 for conversations owned by another user or missing conversations', async () => {
    const alice = await createMember('alice@example.com');
    const bob = await createMember('bob@example.com');
    const { kb } = await seedKnowledgeBase(alice.user.id, '知识库', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
    ]);
    const { conversationId } = await startConversation(alice.token, kb.id);

    const otherRequests = [
      { method: 'GET' as const, url: `/api/conversations/${conversationId}` },
      {
        method: 'PATCH' as const,
        url: `/api/conversations/${conversationId}`,
        payload: { title: '劫持标题' },
      },
      { method: 'DELETE' as const, url: `/api/conversations/${conversationId}` },
    ];
    for (const request of otherRequests) {
      const res = await app.inject({ ...request, headers: bearer(bob.token) });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('会话不存在');
    }

    // Original conversation is untouched.
    const stillThere = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(alice.token),
    });
    expect(stillThere.statusCode).toBe(200);
    expect(stillThere.json().title).toBe('光合作用是什么');

    const missingId = randomUUID();
    for (const request of [
      { method: 'GET' as const, url: `/api/conversations/${missingId}` },
      {
        method: 'PATCH' as const,
        url: `/api/conversations/${missingId}`,
        payload: { title: '新标题' },
      },
      { method: 'DELETE' as const, url: `/api/conversations/${missingId}` },
    ]) {
      const res = await app.inject({ ...request, headers: bearer(alice.token) });
      expect(res.statusCode).toBe(404);
    }

    const invalidId = await app.inject({
      method: 'GET',
      url: '/api/conversations/not-a-uuid',
      headers: bearer(alice.token),
    });
    expect(invalidId.statusCode).toBe(400);
  });

  it('renames a conversation with validation and keeps updatedAt stable', async () => {
    const { user, token } = await createMember('alice@example.com');
    const { kb } = await seedKnowledgeBase(user.id, '知识库', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
    ]);
    const { conversationId } = await startConversation(token, kb.id);

    const before = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    const updatedAtBefore = before.json().updatedAt as string;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
      payload: { title: '  光合作用学习笔记  ' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: conversationId, title: '光合作用学习笔记' });
    expect(res.json().updatedAt).toBe(updatedAtBefore);

    const empty = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
      payload: { title: '   ' },
    });
    expect(empty.statusCode).toBe(400);

    const tooLong = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
      payload: { title: '标'.repeat(101) },
    });
    expect(tooLong.statusCode).toBe(400);

    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: bearer(token),
    });
    expect(list.json()[0].title).toBe('光合作用学习笔记');
  });

  it('deletes a conversation and cascades messages and citations', async () => {
    const { user, token } = await createMember('alice@example.com');
    const { kb } = await seedKnowledgeBase(user.id, '知识库', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
    ]);
    const { conversationId } = await startConversation(token, kb.id);

    const messageRows = await app.db.select().from(messages);
    expect(messageRows).toHaveLength(2);
    expect(await app.db.select().from(citations)).toHaveLength(1);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect(await app.db.select().from(conversations)).toHaveLength(0);
    expect(await app.db.select().from(messages)).toHaveLength(0);
    expect(await app.db.select().from(citations)).toHaveLength(0);

    const again = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    expect(again.statusCode).toBe(404);
  });

  it('reuses the conversation on follow-up and truncates the auto title to 30 chars', async () => {
    const { user, token } = await createMember('alice@example.com');
    const { kb } = await seedKnowledgeBase(user.id, '知识库', [
      { content: '光合作用是植物将光能转化为化学能的过程' },
    ]);

    const longQuestion = '请详细解释一下光合作用在植物细胞中的完整过程以及影响因素有哪些呢';
    const first = await startConversation(token, kb.id, longQuestion);
    const expectedTitle = Array.from(longQuestion).slice(0, 30).join('');
    expect(Array.from(expectedTitle)).toHaveLength(30);

    const followUp = await postChat(token, {
      kbIds: [kb.id],
      conversationId: first.conversationId,
      messages: uiMessages([
        { role: 'user', text: longQuestion },
        { role: 'assistant', text: first.answer },
        { role: 'user', text: '它发生在哪个细胞器' },
      ]),
    });
    expect(followUp.res.statusCode).toBe(200);
    expect(followUp.conversationId).toBe(first.conversationId);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/conversations/${first.conversationId}`,
      headers: bearer(token),
    });
    const body = detail.json() as {
      title: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.title).toBe(expectedTitle);
    expect(body.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(body.messages[0]!.content).toBe(longQuestion);
    expect(body.messages[2]!.content).toBe('它发生在哪个细胞器');

    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: bearer(token),
    });
    expect(list.json()).toHaveLength(1);
  });

  it('keeps citation snapshots after the source document is deleted', async () => {
    const { user, token } = await createMember('alice@example.com');
    const { kb } = await seedKnowledgeBase(user.id, '知识库', [
      {
        content: '光合作用是植物将光能转化为化学能的过程',
        page: 2,
        headingPath: '第一章 > 1.1 光合作用',
      },
    ]);
    const { conversationId } = await startConversation(token, kb.id);

    const deleteKb = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge-bases/${kb.id}`,
      headers: bearer(token),
    });
    expect(deleteKb.statusCode).toBe(204);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}`,
      headers: bearer(token),
    });
    expect(detail.statusCode).toBe(200);
    const assistant = detail.json().messages[1] as {
      citations: Array<Record<string, unknown>>;
    };
    expect(assistant.citations).toHaveLength(1);
    expect(assistant.citations[0]).toMatchObject({
      rank: 1,
      chunkId: null,
      documentName: '生物.pdf',
      page: 2,
      headingPath: '第一章 > 1.1 光合作用',
      snippet: expect.stringContaining('光合作用'),
    });
    expect(typeof assistant.citations[0]!.documentId).toBe('string');
  });
});
