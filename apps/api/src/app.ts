import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { env } from './config/env.js';
import { AppError, ErrorCodes } from './lib/errors.js';
import authPlugin from './plugins/auth.js';
import dbPlugin from './plugins/db.js';
import embedderPlugin from './plugins/embedder.js';
import jobsPlugin from './plugins/jobs.js';
import authRoutes from './modules/auth/routes.js';
import chatRoutes from './modules/chat/routes.js';
import conversationRoutes from './modules/conversations/routes.js';
import documentRoutes from './modules/documents/routes.js';
import knowledgeBaseRoutes from './modules/knowledge-bases/routes.js';
import retrievalRoutes from './modules/retrieval/routes.js';
import healthRoutes from './modules/system/routes.js';
import userRoutes from './modules/users/routes.js';
import { EmbeddingUpstreamError } from './modules/ingestion/embedder.js';
import type { CodeSyncQueue, DocumentIngestQueue } from './modules/ingestion/queue.js';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';

export interface BuildAppOptions {
  databaseUrl?: string;
  logger?: boolean;
  jobQueue?: DocumentIngestQueue;
  codeSyncQueue?: CodeSyncQueue;
  /** Test override for the chat model; defaults to env-based DeepSeek / scripted fake. */
  chatModel?: () => BaseChatModel;
}

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'password',
  '*.password',
  'apiKey',
  '*.apiKey',
];

function resolveLogger(options: BuildAppOptions): boolean | object {
  if (options.logger !== undefined) return options.logger;
  if (env.NODE_ENV === 'test') return false;
  if (env.NODE_ENV === 'development') {
    return {
      level: 'info',
      redact: REDACT_PATHS,
      transport: {
        target: 'pino-pretty',
        options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
      },
    };
  }
  return { level: 'info', redact: REDACT_PATHS };
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: resolveLogger(options) as boolean,
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet);
  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () =>
      new AppError(ErrorCodes.TOO_MANY_REQUESTS, '请求过于频繁，请稍后再试', 429),
  });

  await app.register(multipart, {
    limits: { fileSize: env.MAX_UPLOAD_BYTES, files: 1, fields: 10 },
  });

  await app.register(dbPlugin, { url: options.databaseUrl ?? env.DATABASE_URL });
  await app.register(authPlugin);
  await app.register(embedderPlugin);
  await app.register(jobsPlugin, {
    queue: options.jobQueue,
    codeSyncQueue: options.codeSyncQueue,
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.setNotFoundHandler((_request, reply) => {
    void reply
      .status(404)
      .send({ error: { code: ErrorCodes.NOT_FOUND, message: '接口不存在' } });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      void reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
      return;
    }

    if (error instanceof EmbeddingUpstreamError) {
      request.log.error({ err: error }, 'embedding upstream error');
      void reply.status(502).send({
        error: { code: ErrorCodes.UPSTREAM_ERROR, message: '嵌入服务暂时不可用，请稍后重试' },
      });
      return;
    }

    if (error.validation) {
      void reply.status(400).send({
        error: {
          code: ErrorCodes.VALIDATION_ERROR,
          message: '请求参数校验失败',
          details: error.validation,
        },
      });
      return;
    }

    if (error.statusCode === 413 || error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      void reply.status(413).send({
        error: { code: ErrorCodes.PAYLOAD_TOO_LARGE, message: '请求体超过大小上限' },
      });
      return;
    }

    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      void reply.status(error.statusCode).send({
        error: { code: ErrorCodes.VALIDATION_ERROR, message: '请求格式不正确' },
      });
      return;
    }

    request.log.error({ err: error }, 'unhandled error');
    void reply.status(500).send({
      error: { code: ErrorCodes.INTERNAL_ERROR, message: '服务器内部错误' },
    });
  });

  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api' });
  await app.register(userRoutes, { prefix: '/api/users' });
  await app.register(knowledgeBaseRoutes, { prefix: '/api/knowledge-bases' });
  await app.register(documentRoutes, { prefix: '/api' });
  await app.register(retrievalRoutes, { prefix: '/api/retrieval' });
  await app.register(chatRoutes, { prefix: '/api', createModel: options.chatModel });
  await app.register(conversationRoutes, { prefix: '/api/conversations' });

  return app;
}
