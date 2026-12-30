import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { fileTypeFromBuffer } from 'file-type';
import type { Database } from '../../db/client.js';
import { documents, knowledgeBases, type DocumentRow } from '../../db/schema.js';
import { AppError, ErrorCodes, isUniqueViolation } from '../../lib/errors.js';
import { DOCX_MIME, PDF_MIME } from '../ingestion/parser.js';
import type { DocumentIngestQueue } from '../ingestion/queue.js';

const ALLOWED_UPLOADS: Record<'pdf' | 'docx', { mime: string }> = {
  pdf: { mime: PDF_MIME },
  docx: { mime: DOCX_MIME },
};

export function sanitizeFilename(raw: string): string {
  const base = Array.from(path.basename(raw))
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim();
  return (base || 'document').slice(0, 200);
}

export async function requireKnowledgeBase(
  db: Database,
  kbId: string,
): Promise<{ id: string; type: string }> {
  const [kb] = await db
    .select({ id: knowledgeBases.id, type: knowledgeBases.type })
    .from(knowledgeBases)
    .where(eq(knowledgeBases.id, kbId))
    .limit(1);
  if (!kb) throw AppError.notFound('知识库不存在');
  return kb;
}

export async function listDocuments(db: Database, kbId: string): Promise<DocumentRow[]> {
  return db
    .select()
    .from(documents)
    .where(eq(documents.kbId, kbId))
    .orderBy(desc(documents.createdAt));
}

export async function getDocumentOrThrow(db: Database, documentId: string): Promise<DocumentRow> {
  const [doc] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
  if (!doc) throw AppError.notFound('文档不存在');
  return doc;
}

export interface UploadDocumentInput {
  db: Database;
  uploadDir: string;
  maxUploadBytes: number;
  enqueue: DocumentIngestQueue;
  kbId: string;
  uploadedBy: string;
  filename: string;
  declaredMime: string;
  buffer: Buffer;
}

export async function createDocumentFromUpload(input: UploadDocumentInput): Promise<DocumentRow> {
  const { db, uploadDir, maxUploadBytes, enqueue, kbId, uploadedBy, buffer } = input;
  const kb = await requireKnowledgeBase(db, kbId);
  if (kb.type === 'code') throw AppError.badRequest('代码知识库不支持上传文档');

  const filename = sanitizeFilename(input.filename);
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (ext !== 'pdf' && ext !== 'docx') {
    throw AppError.badRequest('仅支持上传 .pdf 与 .docx 文件');
  }

  const expected = ALLOWED_UPLOADS[ext];
  const declared = (input.declaredMime.split(';')[0] ?? '').trim().toLowerCase();
  if (declared && declared !== expected.mime && declared !== 'application/octet-stream') {
    throw AppError.badRequest('文件类型与扩展名不匹配');
  }

  if (buffer.length === 0) throw AppError.badRequest('文件内容为空');
  if (buffer.length > maxUploadBytes) {
    throw AppError.payloadTooLarge(`文件超过大小上限（${Math.floor(maxUploadBytes / 1024 / 1024)}MB）`);
  }

  const detected = await fileTypeFromBuffer(buffer);
  if (!detected || detected.ext !== ext) {
    throw AppError.badRequest('文件内容与扩展名不匹配');
  }

  const contentHash = createHash('sha256').update(buffer).digest('hex');
  const [existing] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.kbId, kbId), eq(documents.contentHash, contentHash)))
    .limit(1);
  if (existing) throw AppError.conflict('该文件已存在于当前知识库');

  const id = randomUUID();
  const storagePath = `${kbId}/${id}.${ext}`;
  const absolutePath = path.join(uploadDir, storagePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, buffer);

  try {
    const [created] = await db
      .insert(documents)
      .values({
        id,
        kbId,
        filename,
        mimeType: expected.mime,
        sizeBytes: buffer.length,
        contentHash,
        storagePath,
        uploadedBy,
        status: 'pending',
      })
      .returning();
    if (!created) throw new Error('failed to insert document');

    try {
      await enqueue.enqueue(created.id);
    } catch (error) {
      await db
        .update(documents)
        .set({ status: 'failed', errorMessage: '任务入队失败，请重试', updatedAt: new Date() })
        .where(eq(documents.id, created.id));
      throw new AppError(
        ErrorCodes.INTERNAL_ERROR,
        `文档已保存但任务入队失败：${error instanceof Error ? error.message : '未知错误'}`,
        500,
      );
    }

    return created;
  } catch (error) {
    if (!(error instanceof AppError)) {
      await rm(absolutePath, { force: true }).catch(() => {});
    }
    if (isUniqueViolation(error)) {
      await rm(absolutePath, { force: true }).catch(() => {});
      throw AppError.conflict('该文件已存在于当前知识库');
    }
    throw error;
  }
}

export async function deleteDocument(
  db: Database,
  documentId: string,
  uploadDir: string,
): Promise<void> {
  const [deleted] = await db
    .delete(documents)
    .where(eq(documents.id, documentId))
    .returning({ storagePath: documents.storagePath, sourceType: documents.sourceType });
  if (!deleted) throw AppError.notFound('文档不存在');
  if (deleted.sourceType === 'upload') {
    await rm(path.join(uploadDir, deleted.storagePath), { force: true }).catch(() => {});
  }
}

export async function markDocumentForReprocess(
  db: Database,
  documentId: string,
): Promise<DocumentRow> {
  const doc = await getDocumentOrThrow(db, documentId);
  if (doc.sourceType === 'github') {
    throw AppError.badRequest('代码文件请通过知识库同步更新');
  }
  if (doc.status === 'pending' || doc.status === 'processing') {
    throw AppError.conflict('文档正在处理中，请稍后再试');
  }
  const [updated] = await db
    .update(documents)
    .set({ status: 'pending', errorMessage: null, updatedAt: new Date() })
    .where(eq(documents.id, documentId))
    .returning();
  if (!updated) throw AppError.notFound('文档不存在');
  return updated;
}
