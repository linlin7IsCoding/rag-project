import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { AppError } from '../../lib/errors.js';
import type { EmbeddingProvider } from '../ingestion/embedder.js';
import { segmentForTsv } from '../ingestion/jieba.js';

export interface RetrievalTuning {
  denseTop: number;
  sparseTop: number;
  rrfK: number;
}

export interface HybridSearchDeps {
  db: Database;
  embedder: EmbeddingProvider;
  tuning?: Partial<RetrievalTuning>;
}

export interface HybridSearchParams {
  query: string;
  kbIds: string[];
  topK: number;
}

export interface RetrievalResult {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  content: string;
  denseRank: number | null;
  sparseRank: number | null;
  rrfScore: number;
}

const DEFAULT_TUNING: RetrievalTuning = { denseTop: 20, sparseTop: 20, rrfK: 60 };

interface RetrievalRow {
  chunk_id: string;
  document_id: string;
  document_name: string;
  page: number | null;
  heading_path: string | null;
  content: string;
  dense_rk: number | string | null;
  sparse_rk: number | string | null;
  rrf_score: number | string;
}

function toRank(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function hybridSearch(
  deps: HybridSearchDeps,
  params: HybridSearchParams,
): Promise<RetrievalResult[]> {
  const query = params.query.trim();
  if (!query) throw AppError.badRequest('查询不能为空');
  if (params.kbIds.length === 0) throw AppError.badRequest('至少选择一个知识库');

  const tuning = { ...DEFAULT_TUNING, ...deps.tuning };
  const [embedding] = await deps.embedder.embed([query]);
  if (!embedding) return [];

  const vector = `[${embedding.join(',')}]`;
  const segmented = segmentForTsv(query);
  const kbList = sql.join(
    params.kbIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const rows = (await deps.db.execute(sql`
    WITH dense AS (
      SELECT c.id, ROW_NUMBER() OVER (ORDER BY c.embedding <=> ${vector}::vector)::int AS rk
      FROM chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.kb_id IN (${kbList}) AND d.status = 'ready'
      ORDER BY c.embedding <=> ${vector}::vector
      LIMIT ${tuning.denseTop}::int
    ),
    sparse AS (
      SELECT c.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(c.content_tsv, q) DESC)::int AS rk
      FROM chunks c
      JOIN documents d ON d.id = c.document_id
      CROSS JOIN plainto_tsquery('simple', ${segmented}) AS q
      WHERE c.kb_id IN (${kbList}) AND d.status = 'ready' AND c.content_tsv @@ q
      ORDER BY ts_rank_cd(c.content_tsv, q) DESC
      LIMIT ${tuning.sparseTop}::int
    ),
    fused AS (
      SELECT COALESCE(dense.id, sparse.id) AS id,
             dense.rk AS dense_rk,
             sparse.rk AS sparse_rk,
             (COALESCE(1.0 / (${tuning.rrfK}::int + dense.rk), 0)
              + COALESCE(1.0 / (${tuning.rrfK}::int + sparse.rk), 0))::float8 AS rrf_score
      FROM dense
      FULL OUTER JOIN sparse ON dense.id = sparse.id
    )
    SELECT f.id AS chunk_id,
           c.document_id,
           d.filename AS document_name,
           c.page,
           c.heading_path,
           c.content,
           f.dense_rk,
           f.sparse_rk,
           f.rrf_score
    FROM fused f
    JOIN chunks c ON c.id = f.id
    JOIN documents d ON d.id = c.document_id
    ORDER BY f.rrf_score DESC, f.dense_rk NULLS LAST, c.id
    LIMIT ${params.topK}::int
  `)) as unknown as RetrievalRow[];

  return rows.map((row) => ({
    chunkId: row.chunk_id,
    documentId: row.document_id,
    documentName: row.document_name,
    page: row.page,
    headingPath: row.heading_path,
    content: row.content,
    denseRank: toRank(row.dense_rk),
    sparseRank: toRank(row.sparse_rk),
    rrfScore: Number(row.rrf_score),
  }));
}
