import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  conversationDetailDtoSchema,
  conversationSummaryDtoSchema,
} from './dto.js';
import {
  deleteConversation,
  getConversationDetail,
  listConversations,
  renameConversation,
} from './service.js';

const conversationParamsSchema = z.object({ conversationId: z.uuid() });

const renameBodySchema = z.object({
  title: z.string().trim().min(1).max(100),
});

const conversationRoutes: FastifyPluginAsyncZod = async (app) => {
  const auth = { preHandler: [app.authenticate] };

  app.get(
    '/',
    {
      ...auth,
      schema: {
        tags: ['conversations'],
        summary: '当前用户的会话列表（按更新时间倒序）',
        response: { 200: z.array(conversationSummaryDtoSchema) },
      },
    },
    async (request) => listConversations(app.db, request.authUser!.id),
  );

  app.get(
    '/:conversationId',
    {
      ...auth,
      schema: {
        tags: ['conversations'],
        summary: '会话详情（含消息与引用快照）',
        params: conversationParamsSchema,
        response: { 200: conversationDetailDtoSchema },
      },
    },
    async (request) =>
      getConversationDetail(app.db, request.authUser!.id, request.params.conversationId),
  );

  app.patch(
    '/:conversationId',
    {
      ...auth,
      schema: {
        tags: ['conversations'],
        summary: '重命名会话',
        params: conversationParamsSchema,
        body: renameBodySchema,
        response: { 200: conversationSummaryDtoSchema },
      },
    },
    async (request) =>
      renameConversation(
        app.db,
        request.authUser!.id,
        request.params.conversationId,
        request.body.title,
      ),
  );

  app.delete(
    '/:conversationId',
    {
      ...auth,
      schema: {
        tags: ['conversations'],
        summary: '删除会话（级联删除消息与引用）',
        params: conversationParamsSchema,
      },
    },
    async (request, reply) => {
      await deleteConversation(app.db, request.authUser!.id, request.params.conversationId);
      await reply.status(204).send();
    },
  );
};

export default conversationRoutes;
