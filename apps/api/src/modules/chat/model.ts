import { randomUUID } from 'node:crypto';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type {
  BaseLanguageModelCallOptions,
  BaseLanguageModelInput,
} from '@langchain/core/language_models/base';
import {
  BaseChatModel,
  type BaseChatModelParams,
  type BindToolsInput,
} from '@langchain/core/language_models/chat_models';
import {
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import type { Runnable } from '@langchain/core/runnables';
import { ChatDeepSeek } from '@langchain/deepseek';
import type { Env } from '../../config/env.js';
import { EMPTY_TOOL_RESULT, NOT_FOUND_MESSAGE, TOOL_LIMIT_MESSAGE } from './prompt.js';
import { RETRIEVAL_TOOL_NAME } from './retrieval-tool.js';

export function createChatModel(env: Env): BaseChatModel {
  if (env.LLM_PROVIDER === 'fake') return new ScriptedFakeChatModel();
  return new ChatDeepSeek({
    model: env.DEEPSEEK_MODEL,
    apiKey: env.DEEPSEEK_API_KEY,
    configuration: { baseURL: env.DEEPSEEK_BASE_URL },
  });
}

export interface FakeToolCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

export type FakeModelStep =
  | { toolCalls: FakeToolCall[] }
  | { text: string; chunkSize?: number; delayMs?: number }
  | { error: string };

export interface ScriptedFakeChatModelOptions {
  /** Scripted responses per model invocation. When exhausted, the default tool-then-answer flow runs. */
  steps?: FakeModelStep[];
  chunkSize?: number;
  delayMs?: number;
  /** Called at the start of every model invocation with the converted LangChain messages. */
  onInvocation?: (messages: BaseMessage[]) => void;
}

interface FakeModelState {
  stepIndex: number;
}

function messageText(message: BaseMessage | undefined): string {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'object' && part !== null && 'text' in part) {
          const text = (part as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .join('');
  }
  return '';
}

function synthesizeAnswer(toolOutput: string): string {
  if (toolOutput === EMPTY_TOOL_RESULT || toolOutput === TOOL_LIMIT_MESSAGE) {
    return NOT_FOUND_MESSAGE;
  }
  const first = /\[(\d+)\] 来源：[^\n]*\n([\s\S]*?)(?=\n\n\[\d+\] 来源：|$)/.exec(toolOutput);
  if (!first) return NOT_FOUND_MESSAGE;
  const rank = first[1]!;
  const snippet = first[2]!.replace(/\s+/g, ' ').trim().slice(0, 60);
  return `根据知识库内容：${snippet} [${rank}]`;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic fake chat model for tests and key-less local dev.
 * Default flow: call `search_knowledge_base` with the user's question, then answer
 * from the tool output with `[n]` citations.
 */
export class ScriptedFakeChatModel extends BaseChatModel {
  private readonly steps: FakeModelStep[] | undefined;
  private readonly chunkSize: number;
  private readonly delayMs: number;
  private readonly state: FakeModelState;
  private readonly onInvocation: ((messages: BaseMessage[]) => void) | undefined;

  constructor(
    options: ScriptedFakeChatModelOptions & { state?: FakeModelState } = {},
    params?: BaseChatModelParams,
  ) {
    super(params ?? {});
    this.steps = options.steps;
    this.chunkSize = options.chunkSize ?? 6;
    this.delayMs = options.delayMs ?? 0;
    this.state = options.state ?? { stepIndex: 0 };
    this.onInvocation = options.onInvocation;
  }

  _llmType(): string {
    return 'scripted-fake';
  }

  override bindTools(
    _tools: BindToolsInput[],
    _kwargs?: Partial<BaseLanguageModelCallOptions>,
  ): Runnable<BaseLanguageModelInput, AIMessageChunk, BaseLanguageModelCallOptions> {
    return new ScriptedFakeChatModel({
      steps: this.steps,
      chunkSize: this.chunkSize,
      delayMs: this.delayMs,
      state: this.state,
      onInvocation: this.onInvocation,
    }) as unknown as Runnable<BaseLanguageModelInput, AIMessageChunk, BaseLanguageModelCallOptions>;
  }

  private resolveStep(messages: BaseMessage[]): FakeModelStep {
    if (this.steps && this.state.stepIndex < this.steps.length) {
      const step = this.steps[this.state.stepIndex]!;
      this.state.stepIndex += 1;
      return step;
    }
    return this.defaultStep(messages);
  }

  private defaultStep(messages: BaseMessage[]): FakeModelStep {
    let lastHumanIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (HumanMessage.isInstance(messages[i])) {
        lastHumanIndex = i;
        break;
      }
    }
    const afterHuman = messages.slice(lastHumanIndex + 1);
    const toolMessages = afterHuman.filter((message) => ToolMessage.isInstance(message));

    if (toolMessages.length === 0) {
      const query = messageText(messages[lastHumanIndex]).trim() || '知识库内容';
      return { toolCalls: [{ name: RETRIEVAL_TOOL_NAME, args: { query } }] };
    }

    const lastTool = toolMessages[toolMessages.length - 1]!;
    const output =
      typeof lastTool.content === 'string' ? lastTool.content : JSON.stringify(lastTool.content);
    return { text: synthesizeAnswer(output) };
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    this.onInvocation?.(messages);
    const step = this.resolveStep(messages);
    if ('error' in step) throw new Error(step.error);

    if ('toolCalls' in step) {
      for (const [index, call] of step.toolCalls.entries()) {
        options.signal?.throwIfAborted();
        const last = index === step.toolCalls.length - 1;
        const message = new AIMessageChunk({
          content: '',
          tool_call_chunks: [
            {
              type: 'tool_call_chunk',
              id: call.id ?? `call_${randomUUID().slice(0, 8)}`,
              name: call.name,
              args: JSON.stringify(call.args ?? {}),
              index,
            },
          ],
          usage_metadata: last
            ? {
                input_tokens: 10,
                output_tokens: 5 * step.toolCalls.length,
                total_tokens: 10 + 5 * step.toolCalls.length,
              }
            : undefined,
        });
        const chunk = new ChatGenerationChunk({
          text: '',
          message,
          generationInfo: { finish_reason: last ? 'tool_calls' : null },
        });
        yield chunk;
        await runManager?.handleLLMNewToken(
          '',
          { prompt: 0, completion: 0 },
          undefined,
          undefined,
          undefined,
          { chunk },
        );
      }
      return;
    }

    const chars = Array.from(step.text);
    const chunkSize = step.chunkSize ?? this.chunkSize;
    const delayMs = step.delayMs ?? this.delayMs;
    const pieces: string[] = [];
    for (let offset = 0; offset < chars.length; offset += chunkSize) {
      pieces.push(chars.slice(offset, offset + chunkSize).join(''));
    }
    if (pieces.length === 0) pieces.push('');

    let emitted = 0;
    for (const [index, piece] of pieces.entries()) {
      if (delayMs > 0) await abortableSleep(delayMs, options.signal);
      options.signal?.throwIfAborted();
      const last = index === pieces.length - 1;
      const message = new AIMessageChunk({
        content: piece,
        usage_metadata: last
          ? {
              input_tokens: 10,
              output_tokens: chars.length,
              total_tokens: 10 + chars.length,
            }
          : undefined,
      });
      const chunk = new ChatGenerationChunk({
        text: piece,
        message,
        generationInfo: { finish_reason: last ? 'stop' : null },
      });
      yield chunk;
      await runManager?.handleLLMNewToken(
        piece,
        { prompt: 0, completion: emitted },
        undefined,
        undefined,
        undefined,
        { chunk },
      );
      emitted += piece.length;
    }
  }

  override async _generate(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
  ): Promise<ChatResult> {
    let text = '';
    let merged: AIMessageChunk | undefined;
    for await (const chunk of this._streamResponseChunks(messages, options)) {
      text += chunk.text;
      const message = chunk.message as AIMessageChunk;
      merged = merged ? (merged.concat(message) as AIMessageChunk) : message;
    }
    return {
      generations: [{ text, message: merged ?? new AIMessageChunk({ content: text }) }],
    };
  }
}
