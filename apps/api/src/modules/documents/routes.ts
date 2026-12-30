import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { documents } from '../../db/schema.js';
import { AppError, ErrorCodes } from '../../lib/errors.js';
import { documentDtoSchema, toDocumentDto } from './dto.js';
import {
  createDocumentFromUpload,
  deleteDocument,
  getDocumentOrThrow,
  listDocuments,
  markDocumentForReprocess,
  requireKnowledgeBase,
} from './service.js';

const kbParamsSchema = z.object({ kbId: z.uuid() });
const documentParamsSchema = z.object({ documentId: z.uuid() });

const documentRoutes: FastifyPluginAsyncZod = async (app) => {
  const auth = { preHandler: [app.authenticate] };

  app.get(
    '/knowledge-bases/:kbId/documents',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '知识库下的文档列表',
        params: kbParamsSchema,
        response: { 200: z.array(documentDtoSchema) },
      },
    },
    async (request) => {
      await requireKnowledgeBase(app.db, request.params.kbId);
      const rows = await listDocuments(app.db, request.params.kbId);
      return rows.map(toDocumentDto);
    },
  );

  app.post(
    '/knowledge-bases/:kbId/documents',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '上传文档（异步入库）',
        params: kbParamsSchema,
        response: { 202: documentDtoSchema },
      },
    },
    async (request, reply) => {
      const { kbId } = request.params;
      await requireKnowledgeBase(app.db, kbId);

      const part = await request.file();
      if (!part) throw AppError.badRequest('缺少上传文件（表单字段名 file）');

      const buffer = await part.toBuffer();
      const created = await createDocumentFromUpload({
        db: app.db,
        uploadDir: env.UPLOAD_DIR,
        maxUploadBytes: env.MAX_UPLOAD_BYTES,
        enqueue: app.ingestQueue,
        kbId,
        uploadedBy: request.authUser!.id,
        filename: part.filename,
        declaredMime: part.mimetype,
        buffer,
      });

      void reply.status(202);
      return toDocumentDto(created);
    },
  );

  app.get(
    '/documents/:documentId',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '文档详情',
        params: documentParamsSchema,
        response: { 200: documentDtoSchema },
      },
    },
    async (request) =>
      toDocumentDto(await getDocumentOrThrow(app.db, request.params.documentId)),
  );

  app.delete(
    '/documents/:documentId',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '删除文档（含切片与原文件）',
        params: documentParamsSchema,
      },
    },
    async (request, reply) => {
      await deleteDocument(app.db, request.params.documentId, env.UPLOAD_DIR);
      await reply.status(204).send();
    },
  );

  app.post(
    '/documents/:documentId/reprocess',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '重试/重新处理',
        params: documentParamsSchema,
        response: { 202: documentDtoSchema },
      },
    },
    async (request, reply) => {
      const updated = await markDocumentForReprocess(app.db, request.params.documentId);
      try {
        await app.ingestQueue.enqueue(updated.id);
      } catch (error) {
        await app.db
          .update(documents)
          .set({ status: 'failed', errorMessage: '任务入队失败，请重试', updatedAt: new Date() })
          .where(eq(documents.id, updated.id));
        throw new AppError(
          ErrorCodes.INTERNAL_ERROR,
          `任务入队失败：${error instanceof Error ? error.message : '未知错误'}`,
          500,
        );
      }
      void reply.status(202);
      return toDocumentDto(updated);
    },
  );

  app.get(
    '/documents/:documentId/file',
    {
      ...auth,
      schema: {
        tags: ['documents'],
        summary: '下载原始文件',
        params: documentParamsSchema,
      },
    },
    async (request, reply) => {
      const doc = await getDocumentOrThrow(app.db, request.params.documentId);
      const filePath = path.join(env.UPLOAD_DIR, doc.storagePath);
      try {
        await access(filePath);
      } catch {
        throw AppError.notFound('原文件不存在');
      }
      return reply
        .header('content-type', doc.mimeType)
        .header(
          'content-disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
        )
        .send(createReadStream(filePath));
    },
  );
};

export default documentRoutes;
