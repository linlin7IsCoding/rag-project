import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  getKnowledgeBase,
  listKnowledgeBases,
  updateKnowledgeBase,
} from './service.js';
import { knowledgeBaseDtoSchema, toKnowledgeBaseDto } from './dto.js';

const kbParamsSchema = z.object({ kbId: z.uuid() });

const createBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
});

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
        summary: '创建知识库',
        body: createBodySchema,
        response: { 201: knowledgeBaseDtoSchema },
      },
    },
    async (request, reply) => {
      const created = await createKnowledgeBase(app.db, {
        name: request.body.name,
        description: request.body.description,
        createdBy: request.authUser!.id,
      });
      void reply.status(201);
      return toKnowledgeBaseDto(created);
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
