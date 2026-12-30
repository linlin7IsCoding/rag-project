import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { pipeUIMessageStreamToResponse, type UIMessage } from 'ai';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { createChatModel } from './model.js';
import { createChatStream } from './service.js';

export interface ChatRoutesOptions {
  createModel?: () => BaseChatModel;
}

const chatBodySchema = z.object({
  id: z.string().optional(),
  conversationId: z.uuid().nullable().optional(),
  kbIds: z.array(z.uuid()).optional(),
  messages: z
    .array(
      z.looseObject({
        id: z.string().optional(),
        role: z.enum(['user', 'assistant', 'system']),
        parts: z.array(z.looseObject({ type: z.string() })),
      }),
    )
    .min(1),
});

const chatRoutes: FastifyPluginAsyncZod<ChatRoutesOptions> = async (app, opts) => {
  const createModel = opts.createModel ?? (() => createChatModel(env));

  app.post(
    '/chat',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['chat'],
        summary: '流式问答（AI SDK UI Message Stream）',
        body: chatBodySchema,
      },
    },
    async (request, reply) => {
      const abortController = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableFinished) abortController.abort();
      };
      reply.raw.on('close', onClose);

      let result;
      try {
        result = await createChatStream(
          {
            db: app.db,
            embedder: app.embedder,
            createModel,
            config: {
              topK: env.RETRIEVAL_TOP_K,
              historyWindow: env.HISTORY_WINDOW,
              maxSearchCalls: env.AGENT_MAX_SEARCH_CALLS,
              maxCodeReads: env.AGENT_MAX_CODE_READS,
              codeReadMaxLines: env.CODE_READ_MAX_LINES,
              recursionLimit: env.AGENT_RECURSION_LIMIT,
              modelName: env.LLM_PROVIDER === 'fake' ? 'fake' : env.DEEPSEEK_MODEL,
            },
            logError: (error, message) => request.log.error({ err: error }, message),
          },
          {
            userId: request.authUser!.id,
            conversationId: request.body.conversationId ?? null,
            kbIds: request.body.kbIds,
            uiMessages: request.body.messages as unknown as UIMessage[],
            signal: abortController.signal,
          },
        );
      } catch (error) {
        reply.raw.off('close', onClose);
        throw error;
      }

      reply.hijack();
      try {
        await pipeUIMessageStreamToResponse({
          response: reply.raw,
          status: 200,
          headers: { 'X-Conversation-Id': result.conversationId },
          stream: result.stream,
        });
      } finally {
        reply.raw.off('close', onClose);
      }
    },
  );
};

export default chatRoutes;
