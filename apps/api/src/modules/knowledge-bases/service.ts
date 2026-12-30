import { rm } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { env } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import { documents, knowledgeBases } from '../../db/schema.js';
import { AppError, isUniqueViolation } from '../../lib/errors.js';
import type { KnowledgeBaseRowWithCounts } from './dto.js';

const countsSelection = {
  id: knowledgeBases.id,
  name: knowledgeBases.name,
  description: knowledgeBases.description,
  createdAt: knowledgeBases.createdAt,
  updatedAt: knowledgeBases.updatedAt,
  documentCount: sql<number>`count(${documents.id})::int`,
  readyDocumentCount:
    sql<number>`(count(${documents.id}) filter (where ${documents.status} = 'ready'))::int`,
};

export async function listKnowledgeBases(db: Database): Promise<KnowledgeBaseRowWithCounts[]> {
  return db
    .select(countsSelection)
    .from(knowledgeBases)
    .leftJoin(documents, eq(documents.kbId, knowledgeBases.id))
    .groupBy(knowledgeBases.id)
    .orderBy(desc(knowledgeBases.createdAt));
}

export async function getKnowledgeBase(
  db: Database,
  kbId: string,
): Promise<KnowledgeBaseRowWithCounts> {
  const [row] = await db
    .select(countsSelection)
    .from(knowledgeBases)
    .leftJoin(documents, eq(documents.kbId, knowledgeBases.id))
    .where(eq(knowledgeBases.id, kbId))
    .groupBy(knowledgeBases.id)
    .limit(1);

  if (!row) throw AppError.notFound('知识库不存在');
  return row;
}

async function assertNameAvailable(db: Database, name: string, excludeId?: string): Promise<void> {
  const conditions = [sql`lower(${knowledgeBases.name}) = ${name.toLowerCase()}`];
  if (excludeId) conditions.push(ne(knowledgeBases.id, excludeId));
  const [existing] = await db
    .select({ id: knowledgeBases.id })
    .from(knowledgeBases)
    .where(and(...conditions))
    .limit(1);
  if (existing) throw AppError.conflict('知识库名称已存在');
}

export async function createKnowledgeBase(
  db: Database,
  input: { name: string; description?: string; createdBy: string },
): Promise<KnowledgeBaseRowWithCounts> {
  await assertNameAvailable(db, input.name);
  try {
    const [created] = await db
      .insert(knowledgeBases)
      .values({
        name: input.name,
        description: input.description ?? null,
        createdBy: input.createdBy,
      })
      .returning();
    if (!created) throw new Error('failed to insert knowledge base');
    return {
      id: created.id,
      name: created.name,
      description: created.description,
      documentCount: 0,
      readyDocumentCount: 0,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    };
  } catch (error) {
    if (isUniqueViolation(error)) throw AppError.conflict('知识库名称已存在');
    throw error;
  }
}

export async function updateKnowledgeBase(
  db: Database,
  kbId: string,
  patch: { name?: string; description?: string | null },
): Promise<KnowledgeBaseRowWithCounts> {
  await getKnowledgeBase(db, kbId);
  if (patch.name !== undefined) await assertNameAvailable(db, patch.name, kbId);
  try {
    await db
      .update(knowledgeBases)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        updatedAt: new Date(),
      })
      .where(eq(knowledgeBases.id, kbId));
  } catch (error) {
    if (isUniqueViolation(error)) throw AppError.conflict('知识库名称已存在');
    throw error;
  }
  return getKnowledgeBase(db, kbId);
}

export async function deleteKnowledgeBase(
  db: Database,
  kbId: string,
  uploadDir: string = env.UPLOAD_DIR,
): Promise<void> {
  const [deleted] = await db
    .delete(knowledgeBases)
    .where(eq(knowledgeBases.id, kbId))
    .returning({ id: knowledgeBases.id });
  if (!deleted) throw AppError.notFound('知识库不存在');

  await rm(path.join(uploadDir, kbId), { recursive: true, force: true }).catch(() => {});
}
