import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { enqueueInitialCodeSync, requestCodeSync } from '../code/sync-service.js';
import { InvalidRepoUrlError } from '../code/repo-url.js';
import {
  createCodeKnowledgeBase,
  createKnowledgeBase,
  deleteKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
  updateKnowledgeBase,
} from './service.js';
import {
  knowledgeBaseDtoSchema,
  toCodeRepositorySummary,
  toKnowledgeBaseDto,
} from './dto.js';

const kbParamsSchema = z.object({ kbId: z.uuid() });

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  type: z.enum(['document', 'code']).default('document'),
  code: z
    .object({
      repoUrl: z.string().trim().min(1).max(500),
      ref: z.string().trim().max(200).optional(),
    })
    .optional(),
});

const codeSyncResponseSchema = z.object({ status: z.literal('pending') });

const updateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: '至少提供一个要修改的字段' });

const knowledgeBaseRoutes: FastifyPluginAsyncZod = async (app) => {
  const auth = { preHandler: [app.authenticate] };

  app.get(
    '/',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '知识库列表',
        response: { 200: z.array(knowledgeBaseDtoSchema) },
      },
    },
    async () => {
      const rows = await listKnowledgeBases(app.db);
      return rows.map(toKnowledgeBaseDto);
    },
  );

  app.post(
    '/',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '创建知识库（文档 / 代码）',
        body: createBodySchema,
        response: { 201: knowledgeBaseDtoSchema },
      },
    },
    async (request, reply) => {
      const body = request.body;
      if (body.type === 'document') {
        if (body.code) throw AppError.badRequest('文档知识库不支持仓库配置');
        const created = await createKnowledgeBase(app.db, {
          name: body.name,
          description: body.description,
          createdBy: request.authUser!.id,
        });
        void reply.status(201);
        return toKnowledgeBaseDto(created);
      }

      if (!body.code) throw AppError.badRequest('代码知识库需要填写 GitHub 仓库地址');
      try {
        const { kb, repository } = await createCodeKnowledgeBase(app.db, {
          name: body.name,
          description: body.description,
          createdBy: request.authUser!.id,
          repoUrl: body.code.repoUrl,
          ref: body.code.ref,
        });
        const synced = await enqueueInitialCodeSync(
          app.db,
          repository,
          (repositoryId) => app.codeSyncQueue.enqueue(repositoryId),
          app.log as unknown as { info: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void },
        );
        void reply.status(201);
        return toKnowledgeBaseDto({ ...kb, repository: toCodeRepositorySummary(synced) });
      } catch (error) {
        if (error instanceof InvalidRepoUrlError) throw AppError.badRequest(error.message);
        throw error;
      }
    },
  );

  app.get(
    '/:kbId',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '知识库详情',
        params: kbParamsSchema,
        response: { 200: knowledgeBaseDtoSchema },
      },
    },
    async (request) => toKnowledgeBaseDto(await getKnowledgeBase(app.db, request.params.kbId)),
  );

  app.patch(
    '/:kbId',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '重命名/修改描述',
        params: kbParamsSchema,
        body: updateBodySchema,
        response: { 200: knowledgeBaseDtoSchema },
      },
    },
    async (request) => {
      const updated = await updateKnowledgeBase(app.db, request.params.kbId, request.body);
      return toKnowledgeBaseDto(updated);
    },
  );

  app.post(
    '/:kbId/sync',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '触发代码知识库同步（异步）',
        params: kbParamsSchema,
        response: { 202: codeSyncResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await requestCodeSync(app.db, request.params.kbId, (repositoryId) =>
        app.codeSyncQueue.enqueue(repositoryId),
      );
      void reply.status(202);
      return result;
    },
  );

  app.delete(
    '/:kbId',
    {
      ...auth,
      schema: {
        tags: ['knowledge-bases'],
        summary: '删除知识库（级联删除文档/切片/文件）',
        params: kbParamsSchema,
      },
    },
    async (request, reply) => {
      await deleteKnowledgeBase(app.db, request.params.kbId);
      await reply.status(204).send();
    },
  );
};

export default knowledgeBaseRoutes;
