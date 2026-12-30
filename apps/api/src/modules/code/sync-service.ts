import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { codeRepositories, documents, knowledgeBases, type CodeRepository } from '../../db/schema.js';
import { AppError, ErrorCodes } from '../../lib/errors.js';
import type { ChunkOptions } from '../ingestion/chunker.js';
import type { EmbeddingProvider } from '../ingestion/embedder.js';
import type { JobsLogger } from '../ingestion/queue.js';
import { chunkCodeFile, type CodeChunkDraft } from './code-chunker.js';
import { replaceCodeFileIndex } from './code-index-writer.js';
import { mimeForLanguage, type AcceptedCodeFile, type CodeLanguage } from './file-filter.js';
import {
  CodeSyncError,
  userMessageForCodeSyncError,
  type GitHubClient,
} from './github-client.js';
import { resolveImportDocumentId } from './import-resolver.js';

const FAILED_FILE_MESSAGE = '该文件无法解析';

export interface CodeSyncJobContext {
  db: Database;
  github: GitHubClient;
  embedder: EmbeddingProvider;
  logger?: JobsLogger;
  retryLimit: number;
  chunkOptions: ChunkOptions;
}

export interface CodeSyncJob {
  repositoryId: string;
  retryCount: number;
}

export function countCodeLines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

export function codeContentHash(path: string, content: Buffer): string {
  return createHash('sha256').update(path).update('\0').update(content).digest('hex');
}

export function storagePathForCode(
  owner: string,
  name: string,
  commitSha: string,
  filePath: string,
): string {
  return `github://${owner}/${name}@${commitSha}/${filePath}`;
}

function embeddingTextForChunk(
  filePath: string,
  language: CodeLanguage,
  chunk: CodeChunkDraft,
): string {
  const symbol = chunk.headingPath
    ? `${chunk.symbolKind ?? ''} ${chunk.headingPath.replace(/ > /g, '.')}`.trim()
    : '';
  const header = [`文件: ${filePath}`, `语言: ${language}`, symbol ? `符号: ${symbol}` : null]
    .filter(Boolean)
    .join('\n');
  return `${header}\n\n${chunk.content}`;
}

function isPermanentSyncError(error: unknown): boolean {
  if (error instanceof CodeSyncError) {
    return error.code === 'not_found' || error.code === 'unauthorized' || error.code === 'ref_not_found' || error.code === 'too_large';
  }
  if (error instanceof Error && error.name === 'EmbeddingUpstreamError') {
    return (error as { options?: { retryable?: boolean } }).options?.retryable === false;
  }
  return false;
}

function safeSyncMessage(error: unknown): string {
  if (error instanceof CodeSyncError) return error.userMessage;
  if (error instanceof Error && error.name === 'EmbeddingUpstreamError') {
    return '嵌入服务暂时不可用，请稍后重试';
  }
  return '同步失败，请稍后重试';
}

async function markRepositoryFailed(
  db: Database,
  repositoryId: string,
  kbId: string,
  message: string,
): Promise<void> {
  const now = new Date();
  await db
    .update(codeRepositories)
    .set({ status: 'failed', errorMessage: message, updatedAt: now })
    .where(eq(codeRepositories.id, repositoryId));
  await db
    .update(documents)
    .set({ status: 'failed', errorMessage: message, updatedAt: now })
    .where(
      and(
        eq(documents.kbId, kbId),
        eq(documents.sourceType, 'github'),
        inArray(documents.status, ['pending', 'processing']),
      ),
    );
  await db.update(knowledgeBases).set({ updatedAt: now }).where(eq(knowledgeBases.id, kbId));
}

interface ExistingCodeDoc {
  id: string;
  filename: string;
  contentHash: string;
  status: string;
}

async function applySnapshot(
  deps: CodeSyncJobContext,
  repo: CodeRepository,
  commitSha: string,
  files: AcceptedCodeFile[],
): Promise<{ processed: number; skipped: number; deleted: number; failed: number }> {
  const { db } = deps;

  const existing = await db
    .select({
      id: documents.id,
      filename: documents.filename,
      contentHash: documents.contentHash,
      status: documents.status,
    })
    .from(documents)
    .where(and(eq(documents.kbId, repo.kbId), eq(documents.sourceType, 'github')));
  const existingByPath = new Map<string, ExistingCodeDoc>(
    existing.map((doc) => [doc.filename, doc]),
  );

  const snapshotPaths = new Set(files.map((file) => file.path));
  const removed = existing.filter((doc) => !snapshotPaths.has(doc.filename));
  if (removed.length > 0) {
    await db.delete(documents).where(
      inArray(
        documents.id,
        removed.map((doc) => doc.id),
      ),
    );
  }

  const toProcess: AcceptedCodeFile[] = [];
  let skipped = 0;
  for (const file of files) {
    const current = existingByPath.get(file.path);
    const hash = codeContentHash(file.path, file.content);
    if (current && current.contentHash === hash && current.status === 'ready') {
      skipped += 1;
      continue;
    }
    toProcess.push(file);
  }

  // Upsert documents for all files that need (re)indexing, keeping the file list visible while syncing.
  const pathToDocumentId = new Map<string, string>();
  for (const doc of existing) {
    if (snapshotPaths.has(doc.filename) && !toProcess.some((f) => f.path === doc.filename)) {
      pathToDocumentId.set(doc.filename, doc.id);
    }
  }

  const now = new Date();
  const pendingWrites: Array<{
    file: AcceptedCodeFile;
    documentId: string;
    lineCount: number;
    hash: string;
  }> = [];

  for (const file of toProcess) {
    const language = file.language;
    const text = file.content.toString('utf8');
    const lineCount = countCodeLines(text);
    const hash = codeContentHash(file.path, file.content);
    const storagePath = storagePathForCode(repo.owner, repo.name, commitSha, file.path);
    const mimeType = mimeForLanguage(language);
    const current = existingByPath.get(file.path);

    if (current) {
      const [updated] = await db
        .update(documents)
        .set({
          status: 'processing',
          errorMessage: null,
          contentHash: hash,
          sizeBytes: file.content.length,
          lineCount,
          rawContent: text,
          mimeType,
          storagePath,
          pageCount: null,
          updatedAt: now,
        })
        .where(eq(documents.id, current.id))
        .returning({ id: documents.id });
      if (!updated) continue;
      pathToDocumentId.set(file.path, updated.id);
      pendingWrites.push({ file, documentId: updated.id, lineCount, hash });
    } else {
      const [created] = await db
        .insert(documents)
        .values({
          kbId: repo.kbId,
          filename: file.path,
          mimeType,
          sizeBytes: file.content.length,
          contentHash: hash,
          storagePath,
          sourceType: 'github',
          rawContent: text,
          lineCount,
          status: 'processing',
          uploadedBy: repo.createdBy,
        })
        .returning({ id: documents.id });
      if (!created) continue;
      pathToDocumentId.set(file.path, created.id);
      pendingWrites.push({ file, documentId: created.id, lineCount, hash });
    }
  }

  let failed = 0;
  const parsed: Array<{
    file: AcceptedCodeFile;
    documentId: string;
    lineCount: number;
    chunks: CodeChunkDraft[];
    symbols: Awaited<ReturnType<typeof chunkCodeFile>>['symbols'];
    imports: Awaited<ReturnType<typeof chunkCodeFile>>['imports'];
  }> = [];

  for (const item of pendingWrites) {
    try {
      const result = await chunkCodeFile({
        language: item.file.language,
        content: item.file.content.toString('utf8'),
        options: deps.chunkOptions,
      });
      parsed.push({
        file: item.file,
        documentId: item.documentId,
        lineCount: item.lineCount,
        chunks: result.chunks,
        symbols: result.symbols,
        imports: result.imports,
      });
    } catch (error) {
      failed += 1;
      deps.logger?.error(
        { documentId: item.documentId, path: item.file.path, err: error },
        'code file chunk failed',
      );
      await db
        .update(documents)
        .set({
          status: 'failed',
          errorMessage: FAILED_FILE_MESSAGE,
          chunkCount: 0,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, item.documentId));
    }
  }

  const embedInputs: string[] = [];
  for (const entry of parsed) {
    for (const chunk of entry.chunks) {
      embedInputs.push(embeddingTextForChunk(entry.file.path, entry.file.language, chunk));
    }
  }
  const embeddings = embedInputs.length > 0 ? await deps.embedder.embed(embedInputs) : [];
  let offset = 0;
  for (const entry of parsed) {
    const count = entry.chunks.length;
    const slice = embeddings.slice(offset, offset + count);
    offset += count;
    if (slice.length !== count) {
      throw new Error('embedding result count mismatch');
    }
    const chunksWithEmbedding = entry.chunks.map((chunk, index) => ({
      ...chunk,
      embedding: slice[index]!,
    }));
    await replaceCodeFileIndex(db, {
      documentId: entry.documentId,
      kbId: repo.kbId,
      lineCount: entry.lineCount,
      chunks: chunksWithEmbedding,
      symbols: entry.symbols,
      imports: entry.imports,
      resolveImportedDocumentId: (specifier) =>
        resolveImportDocumentId(entry.file.path, entry.file.language, specifier, pathToDocumentId),
    });
  }

  const [counts] = await db
    .select({
      fileCount: sql<number>`(count(*) filter (where ${documents.status} = 'ready'))::int`,
      chunkCount: sql<number>`(coalesce(sum(${documents.chunkCount}) filter (where ${documents.status} = 'ready'), 0))::int`,
    })
    .from(documents)
    .where(and(eq(documents.kbId, repo.kbId), eq(documents.sourceType, 'github')));

  const finishedAt = new Date();
  await db
    .update(codeRepositories)
    .set({
      status: 'ready',
      currentCommitSha: commitSha,
      errorMessage: null,
      fileCount: counts?.fileCount ?? 0,
      chunkCount: counts?.chunkCount ?? 0,
      lastSyncedAt: finishedAt,
      updatedAt: finishedAt,
    })
    .where(eq(codeRepositories.id, repo.id));
  await db
    .update(knowledgeBases)
    .set({ updatedAt: finishedAt })
    .where(eq(knowledgeBases.id, repo.kbId));

  return { processed: parsed.length, skipped, deleted: removed.length, failed };
}

/** Worker-level entry point for a code repository sync job. */
export async function processCodeSyncJob(
  deps: CodeSyncJobContext,
  job: CodeSyncJob,
): Promise<void> {
  const startedAt = Date.now();
  const [repo] = await deps.db
    .select()
    .from(codeRepositories)
    .where(eq(codeRepositories.id, job.repositoryId))
    .limit(1);
  if (!repo) return; // repository (or its knowledge base) was deleted

  await deps.db
    .update(codeRepositories)
    .set({ status: 'syncing', errorMessage: null, updatedAt: new Date() })
    .where(eq(codeRepositories.id, repo.id));

  try {
    const sha = await deps.github.resolveCommit(repo.owner, repo.name, repo.ref);
    const snapshot = await deps.github.downloadTarball(repo.owner, repo.name, sha);
    const stats = await applySnapshot(deps, repo, sha, snapshot.files);

    deps.logger?.info(
      {
        repositoryId: repo.id,
        kbId: repo.kbId,
        commitSha: sha,
        ...stats,
        skippedByReason: snapshot.skipped,
        durationMs: Date.now() - startedAt,
      },
      'code repository sync completed',
    );
  } catch (error) {
    const canRetry = !isPermanentSyncError(error) && job.retryCount < deps.retryLimit;
    if (canRetry) {
      await deps.db
        .update(codeRepositories)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(eq(codeRepositories.id, repo.id));
      throw error;
    }
    const message = safeSyncMessage(error);
    await markRepositoryFailed(deps.db, repo.id, repo.kbId, message);
    deps.logger?.error(
      {
        repositoryId: repo.id,
        kbId: repo.kbId,
        err: error,
        userMessage: userMessageForCodeSyncError(error),
      },
      'code repository sync failed',
    );
  }
}

export async function enqueueInitialCodeSync(
  db: Database,
  repository: CodeRepository,
  enqueue: (repositoryId: string) => Promise<void>,
  logger?: JobsLogger,
): Promise<CodeRepository> {
  try {
    await enqueue(repository.id);
    return repository;
  } catch (error) {
    logger?.error({ repositoryId: repository.id, err: error }, 'failed to enqueue code sync');
    const [updated] = await db
      .update(codeRepositories)
      .set({ status: 'failed', errorMessage: '任务入队失败，请稍后重试', updatedAt: new Date() })
      .where(eq(codeRepositories.id, repository.id))
      .returning();
    return updated ?? repository;
  }
}

export async function requestCodeSync(
  db: Database,
  kbId: string,
  enqueue: (repositoryId: string) => Promise<void>,
): Promise<{ status: 'pending' }> {
  const [kb] = await db
    .select({ id: knowledgeBases.id, type: knowledgeBases.type })
    .from(knowledgeBases)
    .where(eq(knowledgeBases.id, kbId))
    .limit(1);
  if (!kb) throw AppError.notFound('知识库不存在');
  if (kb.type !== 'code') throw AppError.badRequest('仅代码知识库支持同步');

  const [repo] = await db
    .select()
    .from(codeRepositories)
    .where(eq(codeRepositories.kbId, kbId))
    .limit(1);
  if (!repo) throw AppError.notFound('代码仓库不存在');
  if (repo.status === 'pending' || repo.status === 'syncing') {
    throw AppError.conflict('同步正在进行中，请稍后再试');
  }

  const claimed = await db
    .update(codeRepositories)
    .set({ status: 'pending', errorMessage: null, updatedAt: new Date() })
    .where(and(eq(codeRepositories.id, repo.id), inArray(codeRepositories.status, ['ready', 'failed'])))
    .returning({ id: codeRepositories.id });
  if (claimed.length === 0) throw AppError.conflict('同步正在进行中，请稍后再试');

  try {
    await enqueue(repo.id);
  } catch {
    await db
      .update(codeRepositories)
      .set({ status: 'failed', errorMessage: '任务入队失败，请稍后重试', updatedAt: new Date() })
      .where(eq(codeRepositories.id, repo.id));
    throw new AppError(ErrorCodes.INTERNAL_ERROR, '同步任务入队失败，请稍后重试', 500);
  }
  return { status: 'pending' };
}
