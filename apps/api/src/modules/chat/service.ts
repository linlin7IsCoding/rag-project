import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { toBaseMessages, toUIMessageStream } from '@ai-sdk/langchain';
import type { UIMessage, UIMessageChunk } from 'ai';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { createAgent } from 'langchain';
import type { Database } from '../../db/client.js';
import { citations, conversations, documents, messages } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import type { EmbeddingProvider } from '../ingestion/embedder.js';
import { CitationRegistry } from './citation-registry.js';
import { CODE_AGENT_PROMPT, NOT_FOUND_MESSAGE, SYSTEM_PROMPT } from './prompt.js';
import { createCodeTools } from './code-tools.js';
import { createRetrievalTool } from './retrieval-tool.js';
import { resolveKnowledgeBaseIds } from '../knowledge-bases/service.js';

export interface ChatConfig {
  topK: number;
  historyWindow: number;
  maxSearchCalls: number;
  maxCodeReads: number;
  codeReadMaxLines: number;
  recursionLimit: number;
  modelName: string;
}

export interface ChatDeps {
  db: Database;
  embedder: EmbeddingProvider;
  createModel: () => BaseChatModel;
  config: ChatConfig;
  logError?: (error: unknown, message: string) => void;
}

export interface ChatInput {
  userId: string;
  conversationId: string | null;
  /** 省略或为空数组时检索全部知识库。 */
  kbIds?: string[];
  uiMessages: UIMessage[];
  signal: AbortSignal;
}

export interface ChatStreamResult {
  conversationId: string;
  stream: ReadableStream<UIMessageChunk>;
}

type StreamStatus = 'completed' | 'interrupted' | 'failed';

const MAX_QUESTION_LENGTH = 2000;
const TITLE_MAX_LENGTH = 30;

export function extractQuestion(uiMessages: UIMessage[]): string {
  const lastUser = [...uiMessages].reverse().find((message) => message.role === 'user');
  if (!lastUser) throw AppError.badRequest('缺少用户问题');
  const text = (lastUser.parts ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => (part as { text?: string }).text ?? '')
    .join('')
    .trim();
  if (!text) throw AppError.badRequest('问题不能为空');
  if (Array.from(text).length > MAX_QUESTION_LENGTH) {
    throw AppError.badRequest(`问题过长，最多 ${MAX_QUESTION_LENGTH} 字`);
  }
  return text;
}

function titleFromQuestion(question: string): string {
  return Array.from(question).slice(0, TITLE_MAX_LENGTH).join('');
}

function friendlyError(error: Error | null): string {
  const message = error?.message ?? '';
  if (error?.name === 'EmbeddingUpstreamError' || message.includes('嵌入服务')) {
    return '嵌入服务暂时不可用，请稍后重试';
  }
  if (error?.name === 'GraphRecursionError' || message.includes('Recursion limit')) {
    return '分析步骤超出上限，请缩小问题范围或稍后重试';
  }
  return 'AI 服务暂时不可用，请稍后重试';
}

/** Holds back a trailing partial marker such as `[` or `[12` until more text arrives. */
class CitationStripper {
  private pending = '';

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  push(delta: string): string {
    let text = this.pending + delta;
    this.pending = '';
    const tail = /\[[0-9]*$/.exec(text);
    if (tail) {
      this.pending = tail[0];
      text = text.slice(0, text.length - tail[0].length);
    }
    return text.replace(/\[\d+\]/g, '');
  }

  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return rest.replace(/\[\d+\]/g, '');
  }
}

function fixedTextStream(messageId: string, text: string): ReadableStream<UIMessageChunk> {
  const textId = `${messageId}-text`;
  const chunks: UIMessageChunk[] = [
    { type: 'start', messageId },
    { type: 'text-start', id: textId },
    { type: 'text-delta', id: textId, delta: text },
    { type: 'text-end', id: textId },
    { type: 'finish' },
  ];
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** LangGraph's on_tool_end output is a serialized ToolMessage; expose its text content to the UI. */
function normalizeToolOutput(output: unknown): unknown {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const candidate = output as {
      kwargs?: { content?: unknown };
      content?: unknown;
    };
    const content = candidate.kwargs?.content ?? candidate.content;
    if (typeof content === 'string') return content;
  }
  return output;
}

interface LangChainEvent {
  event?: string;
  run_id?: string;
  name?: string;
  data?: Record<string, unknown>;
}

export async function createChatStream(deps: ChatDeps, input: ChatInput): Promise<ChatStreamResult> {
  const { db, config } = deps;
  const question = extractQuestion(input.uiMessages);

  let conversationId: string;
  if (input.conversationId) {
    const [existing] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.userId, input.userId),
        ),
      )
      .limit(1);
    if (!existing) throw AppError.notFound('会话不存在');
    conversationId = existing.id;
  } else {
    const [created] = await db
      .insert(conversations)
      .values({ userId: input.userId, title: titleFromQuestion(question) })
      .returning({ id: conversations.id });
    if (!created) throw new Error('failed to create conversation');
    conversationId = created.id;
  }

  await db.insert(messages).values({
    conversationId,
    role: 'user',
    content: question,
    status: 'completed',
  });

  const kbIds = await resolveKnowledgeBaseIds(db, input.kbIds);

  let readyCount = 0;
  let hasCodeDocs = false;
  if (kbIds.length > 0) {
    const [readyRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(documents)
      .where(and(inArray(documents.kbId, kbIds), eq(documents.status, 'ready')));
    readyCount = readyRow?.count ?? 0;

    if (readyCount > 0) {
      const [codeRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(documents)
        .where(
          and(
            inArray(documents.kbId, kbIds),
            eq(documents.status, 'ready'),
            eq(documents.sourceType, 'github'),
          ),
        );
      hasCodeDocs = (codeRow?.count ?? 0) > 0;
    }
  }

  // FR-044: no ready documents → fixed notice without calling the model.
  if (readyCount === 0) {
    const assistantId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(messages).values({
        id: assistantId,
        conversationId,
        role: 'assistant',
        content: NOT_FOUND_MESSAGE,
        status: 'completed',
        model: null,
      });
      await tx
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, conversationId));
    });
    return { conversationId, stream: fixedTextStream(assistantId, NOT_FOUND_MESSAGE) };
  }

  const registry = new CitationRegistry();
  const retrievalTool = createRetrievalTool({
    db,
    embedder: deps.embedder,
    kbIds,
    topK: config.topK,
    maxCalls: config.maxSearchCalls,
    registry,
  });
  const tools: StructuredToolInterface[] = [retrievalTool];
  if (hasCodeDocs) {
    tools.push(
      ...createCodeTools({
        db,
        kbIds,
        maxCalls: config.maxCodeReads,
        maxReadLines: config.codeReadMaxLines,
        registry,
      }),
    );
  }
  const model = deps.createModel();
  const history = input.uiMessages.slice(-config.historyWindow);
  const lcMessages = await toBaseMessages(history);
  const agent = createAgent({
    model,
    tools,
    systemPrompt: hasCodeDocs ? `${SYSTEM_PROMPT}

${CODE_AGENT_PROMPT}` : SYSTEM_PROMPT,
  });

  const abortController = new AbortController();
  const signal = AbortSignal.any([input.signal, abortController.signal]);

  const toolInputsByRunId = new Map<string, unknown>();
  let capturedError: Error | null = null;
  let promptTokens = 0;
  let completionTokens = 0;

  const rawEvents = agent.streamEvents(
    { messages: lcMessages },
    { version: 'v2', signal, recursionLimit: config.recursionLimit },
  );

  async function* tappedEvents() {
    for await (const raw of rawEvents) {
      const event = raw as unknown as LangChainEvent;
      if (event.event === 'on_chat_model_end') {
        const output = event.data?.output as
          | { usage_metadata?: { input_tokens?: number; output_tokens?: number } }
          | undefined;
        const usage = output?.usage_metadata;
        if (usage) {
          promptTokens += usage.input_tokens ?? 0;
          completionTokens += usage.output_tokens ?? 0;
        }
      } else if (event.event === 'on_tool_start') {
        const runId = event.run_id ?? (event.data?.run_id as string | undefined);
        if (runId) toolInputsByRunId.set(runId, event.data?.input);
      }
      yield raw;
    }
  }

  const baseStream = toUIMessageStream(
    tappedEvents() as unknown as AsyncIterable<never>,
    {
      onError: (error) => {
        capturedError = error;
      },
    },
  );

  const assistantMessageId = randomUUID();
  const state = {
    text: '',
    aborted: false,
    failed: false,
    errorMessage: null as string | null,
  };
  const stripper = new CitationStripper();
  const injectedToolInputs = new Set<string>();
  let citationsEmitted = false;

  let persistPromise: Promise<void> | null = null;
  const persist = () => (persistPromise ??= persistAssistant());

  // Only cite chunks the model actually referenced with [n]; an answer that
  // reports "not found" must not expose the raw retrieval hits as citations.
  function citedSnapshots(): CitationRegistry['citations'] {
    if (state.failed) return [];
    return registry.referencedIn(state.text);
  }

  async function persistAssistant(): Promise<void> {
    const status: StreamStatus = state.aborted
      ? 'interrupted'
      : state.failed
        ? 'failed'
        : 'completed';
    const snapshots = status === 'failed' ? [] : registry.referencedIn(state.text);
    try {
      await db.transaction(async (tx) => {
        await tx.insert(messages).values({
          id: assistantMessageId,
          conversationId,
          role: 'assistant',
          content: state.text,
          status,
          model: config.modelName,
          promptTokens: promptTokens > 0 ? promptTokens : null,
          completionTokens: completionTokens > 0 ? completionTokens : null,
          errorMessage: state.errorMessage,
        });
        if (snapshots.length > 0) {
          await tx.insert(citations).values(
            snapshots.map((snapshot) => ({
              messageId: assistantMessageId,
              chunkId: snapshot.chunkId,
              documentId: snapshot.documentId,
              documentName: snapshot.documentName,
              page: snapshot.page,
              headingPath: snapshot.headingPath,
              startLine: snapshot.startLine,
              endLine: snapshot.endLine,
              snippet: snapshot.snippet,
              rank: snapshot.rank,
              score: snapshot.score,
            })),
          );
        }
        await tx
          .update(conversations)
          .set({ updatedAt: new Date() })
          .where(eq(conversations.id, conversationId));
      });
    } catch (error) {
      deps.logError?.(error, 'failed to persist assistant message');
    }
  }

  function transformChunk(chunk: UIMessageChunk): UIMessageChunk[] {
    if (chunk.type === 'start') {
      return [{ ...chunk, messageId: assistantMessageId }];
    }
    if (chunk.type === 'text-delta') {
      let delta: string;
      if (registry.size === 0) {
        delta = stripper.push(chunk.delta);
      } else if (stripper.hasPending) {
        delta = stripper.flush() + chunk.delta;
      } else {
        delta = chunk.delta;
      }
      if (delta.length === 0) return [];
      state.text += delta;
      return [{ ...chunk, delta }];
    }
    if (chunk.type === 'text-end') {
      const out: UIMessageChunk[] = [];
      if (stripper.hasPending) {
        const rest = stripper.flush();
        if (rest.length > 0) {
          state.text += rest;
          out.push({ type: 'text-delta', id: chunk.id, delta: rest });
        }
      }
      out.push(chunk);
      return out;
    }
    if (chunk.type === 'tool-input-start') {
      const out: UIMessageChunk[] = [chunk];
      if (!injectedToolInputs.has(chunk.toolCallId) && toolInputsByRunId.has(chunk.toolCallId)) {
        injectedToolInputs.add(chunk.toolCallId);
        out.push({
          type: 'tool-input-available',
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          input: toolInputsByRunId.get(chunk.toolCallId),
          dynamic: true,
        });
      }
      return out;
    }
    if (chunk.type === 'error') {
      if (state.aborted || signal.aborted) {
        state.aborted = true;
        return [];
      }
      state.failed = true;
      state.errorMessage = friendlyError(capturedError);
      deps.logError?.(capturedError, 'chat model stream error');
      return [{ type: 'error', errorText: state.errorMessage }];
    }
    if (chunk.type === 'tool-output-available') {
      return [{ ...chunk, output: normalizeToolOutput(chunk.output) }];
    }
    if (chunk.type === 'tool-output-error') {
      return [{ ...chunk, errorText: '知识库检索失败，请稍后重试' }];
    }
    if (chunk.type === 'finish') {
      const out: UIMessageChunk[] = [];
      const snapshots = citedSnapshots();
      if (snapshots.length > 0 && !citationsEmitted) {
        citationsEmitted = true;
        out.push({
          type: 'data-citations',
          id: randomUUID(),
          data: { citations: snapshots },
        });
      }
      out.push(chunk);
      return out;
    }
    return [chunk];
  }

  const reader = baseStream.getReader();
  let cancelled = false;

  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      void (async () => {
        try {
          while (!cancelled) {
            const { done, value } = await reader.read();
            if (done || cancelled) break;
            for (const chunk of transformChunk(value)) controller.enqueue(chunk);
          }
          if (cancelled) return;
          {
            const snapshots = citedSnapshots();
            if (snapshots.length > 0 && !citationsEmitted) {
              citationsEmitted = true;
              controller.enqueue({
                type: 'data-citations',
                id: randomUUID(),
                data: { citations: snapshots },
              });
            }
          }
          if (signal.aborted) state.aborted = true;
          await persist();
          controller.close();
        } catch (error) {
          if (signal.aborted) {
            state.aborted = true;
          } else {
            state.failed = true;
            state.errorMessage = friendlyError(error instanceof Error ? error : null);
            deps.logError?.(error, 'chat stream failed');
          }
          await persist();
          if (!cancelled) {
            try {
              controller.enqueue({
                type: 'error',
                errorText: state.errorMessage ?? 'AI 服务暂时不可用，请稍后重试',
              });
              controller.close();
            } catch {
              // stream already closed by the consumer
            }
          }
        }
      })();
    },
    async cancel() {
      cancelled = true;
      state.aborted = true;
      abortController.abort();
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      await persist();
    },
  });

  return { conversationId, stream };
}
