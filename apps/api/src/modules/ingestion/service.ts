import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, lt, ne } from 'drizzle-orm';
import { env } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import { documents } from '../../db/schema.js';
import { chunkBlocks, type ChunkOptions } from './chunker.js';
import type { EmbeddingProvider } from './embedder.js';
import { replaceDocumentChunks } from './index-writer.js';
import { EmptyTextError, parseDocumentFile } from './parser.js';

export class PermanentIngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentIngestError';
  }
}

export interface IngestDeps {
  db: Database;
  embedder: EmbeddingProvider;
  uploadDir?: string;
  chunkOptions?: ChunkOptions;
  logger?: { info: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
}

function defaultChunkOptions(): ChunkOptions {
  return {
    targetTokens: env.CHUNK_TARGET_TOKENS,
    maxTokens: env.CHUNK_MAX_TOKENS,
    overlapTokens: env.CHUNK_OVERLAP_TOKENS,
  };
}

/** Runs the full ingestion pipeline for one document, assuming it exists and is not already processing. */
export async function ingestDocument(deps: IngestDeps, documentId: string): Promise<void> {
  const { db } = deps;

  const [doc] = await db
    .update(documents)
    .set({ status: 'processing', errorMessage: null, updatedAt: new Date() })
    .where(and(eq(documents.id, documentId), ne(documents.status, 'processing')))
    .returning();

  if (!doc) return; // deleted or already being processed elsewhere

  const uploadDir = deps.uploadDir ?? env.UPLOAD_DIR;
  const filePath = path.join(uploadDir, doc.storagePath);

  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PermanentIngestError('原文件不存在，请删除后重新上传');
    }
    throw error;
  }

  const parsed = await parseDocumentFile(buffer, doc.mimeType);
  const drafts = chunkBlocks(parsed.blocks, deps.chunkOptions ?? defaultChunkOptions());
  if (drafts.length === 0) throw new EmptyTextError();

  const embeddings = await deps.embedder.embed(drafts.map((draft) => draft.content));

  const written = await replaceDocumentChunks(db, {
    documentId,
    kbId: doc.kbId,
    pageCount: parsed.pageCount,
    chunks: drafts.map((draft, index) => ({
      content: draft.content,
      tokenCount: draft.tokenCount,
      page: draft.page,
      headingPath: draft.headingPath,
      embedding: embeddings[index]!,
    })),
  });

  if (!written) {
    deps.logger?.info({ documentId }, 'document deleted during ingestion; skipped write');
  }
}

function toReadableError(error: unknown): string {
  if (error instanceof EmptyTextError || error instanceof PermanentIngestError) {
    return error.message;
  }
  if (error instanceof Error && error.name === 'EmbeddingUpstreamError') {
    // Upstream bodies and env names stay in server logs; the UI only shows a safe, actionable hint.
    return '嵌入服务暂时不可用，请稍后重试';
  }
  return '文档处理失败，请稍后重试';
}

function isPermanent(error: unknown): boolean {
  if (error instanceof EmptyTextError || error instanceof PermanentIngestError) return true;
  if (error instanceof Error && error.name === 'EmbeddingUpstreamError') {
    return (error as { options?: { retryable?: boolean } }).options?.retryable === false;
  }
  return false;
}

export interface IngestJobContext extends IngestDeps {
  retryLimit: number;
}

/**
 * Worker-level entry point: runs ingestion and decides whether to retry (rethrow for pg-boss)
 * or mark the document permanently failed.
 */
export async function processIngestJob(
  deps: IngestJobContext,
  job: { documentId: string; retryCount: number },
): Promise<void> {
  const { db } = deps;
  try {
    await ingestDocument(deps, job.documentId);
  } catch (error) {
    const shouldRetry = !isPermanent(error) && job.retryCount < deps.retryLimit;
    const message = toReadableError(error);

    await db
      .update(documents)
      .set({
        status: shouldRetry ? 'pending' : 'failed',
        errorMessage: shouldRetry ? null : message,
        updatedAt: new Date(),
      })
      .where(eq(documents.id, job.documentId));

    if (shouldRetry) throw error;
    deps.logger?.error({ documentId: job.documentId, err: error }, 'document ingestion failed');
  }
}

/** Marks documents stuck in `processing` longer than timeoutMs as failed. */
export async function sweepStuckDocuments(db: Database, timeoutMs = 10 * 60 * 1000): Promise<number> {
  const cutoff = new Date(Date.now() - timeoutMs);
  const updated = await db
    .update(documents)
    .set({ status: 'failed', errorMessage: '处理超时，请重试', updatedAt: new Date() })
    .where(and(eq(documents.status, 'processing'), lt(documents.updatedAt, cutoff)))
    .returning({ id: documents.id });
  return updated.length;
}
