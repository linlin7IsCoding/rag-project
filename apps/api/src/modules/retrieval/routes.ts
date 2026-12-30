import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { resolveKnowledgeBaseIds } from '../knowledge-bases/service.js';
import { hybridSearch } from './search.js';

const searchBodySchema = z.object({
  query: z.string().trim().min(1).max(2000),
  kbIds: z.array(z.uuid()).optional(),
  topK: z.number().int().min(1).max(10).default(env.RETRIEVAL_TOP_K),
});

const retrievalResultSchema = z.object({
  chunkId: z.uuid(),
  documentId: z.uuid(),
  documentName: z.string(),
  page: z.number().int().nullable(),
  headingPath: z.string().nullable(),
  content: z.string(),
  denseRank: z.number().int().nullable(),
  sparseRank: z.number().int().nullable(),
  rrfScore: z.number(),
  sourceType: z.enum(['upload', 'github']),
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  language: z.string().nullable(),
  symbolName: z.string().nullable(),
  symbolKind: z.string().nullable(),
});

const retrievalRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/search',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['retrieval'],
        summary: '检索调试（返回候选切片与三路排名）',
        body: searchBodySchema,
        response: { 200: z.object({ results: z.array(retrievalResultSchema) }) },
      },
    },
    async (request) => {
      const kbIds = await resolveKnowledgeBaseIds(app.db, request.body.kbIds);
      if (kbIds.length === 0) return { results: [] };
      const results = await hybridSearch(
        {
          db: app.db,
          embedder: app.embedder,
          tuning: {
            denseTop: env.RETRIEVAL_DENSE_TOP,
            sparseTop: env.RETRIEVAL_SPARSE_TOP,
            rrfK: env.RRF_K,
          },
        },
        {
          query: request.body.query,
          kbIds,
          topK: request.body.topK,
        },
      );
      return { results };
    },
  );
};

export default retrievalRoutes;
