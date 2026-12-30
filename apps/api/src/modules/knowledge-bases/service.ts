import { rm } from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { env } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import {
  codeRepositories,
  documents,
  knowledgeBases,
  type CodeRepository,
  type KnowledgeBase,
} from '../../db/schema.js';
import { AppError, isUniqueViolation } from '../../lib/errors.js';
import { parseRepoRef, parseRepoUrl } from '../code/repo-url.js';
import {
  toCodeRepositorySummary,
  type KnowledgeBaseRowWithCounts,
} from './dto.js';

const countsSelection = {
  id: knowledgeBases.id,
  name: knowledgeBases.name,
  description: knowledgeBases.description,
  type: knowledgeBases.type,
  createdAt: knowledgeBases.createdAt,
  updatedAt: knowledgeBases.updatedAt,
  documentCount: sql<number>`count(${documents.id})::int`,
  readyDocumentCount:
    sql<number>`(count(${documents.id}) filter (where ${documents.status} = 'ready'))::int`,
};

type CountsRow = Omit<KnowledgeBaseRowWithCounts, 'type' | 'repository'> & { type: string };

async function attachRepositories(
  db: Database,
  rows: CountsRow[],
): Promise<KnowledgeBaseRowWithCounts[]> {
  if (rows.length === 0) return [];
  const repos = await db
    .select()
    .from(codeRepositories)
    .where(
      inArray(
        codeRepositories.kbId,
        rows.map((row) => row.id),
      ),
    );
  const byKb = new Map(repos.map((repo) => [repo.kbId, repo]));
  return rows.map((row) => {
    const repo = byKb.get(row.id);
    return {
      ...row,
      type: row.type === 'code' ? 'code' : 'document',
      repository: repo ? toCodeRepositorySummary(repo) : null,
    };
  });
}

/** 显式指定知识库时按指定范围检索；省略或为空时默认检索全部知识库。 */
export async function resolveKnowledgeBaseIds(
  db: Database,
  kbIds?: string[],
): Promise<string[]> {
  if (kbIds && kbIds.length > 0) return [...new Set(kbIds)];
  const rows = await db.select({ id: knowledgeBases.id }).from(knowledgeBases);
  return rows.map((row) => row.id);
}

export async function listKnowledgeBases(db: Database): Promise<KnowledgeBaseRowWithCounts[]> {
  const rows = await db
    .select(countsSelection)
    .from(knowledgeBases)
    .leftJoin(documents, eq(documents.kbId, knowledgeBases.id))
    .groupBy(knowledgeBases.id)
    .orderBy(desc(knowledgeBases.createdAt));
  return attachRepositories(db, rows);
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
  const [withRepo] = await attachRepositories(db, [row]);
  return withRepo!;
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

function toDocumentKbRow(kb: KnowledgeBase, counts: { documentCount: number; readyDocumentCount: number }): KnowledgeBaseRowWithCounts {
  return {
    id: kb.id,
    name: kb.name,
    description: kb.description,
    type: kb.type === 'code' ? 'code' : 'document',
    repository: null,
    documentCount: counts.documentCount,
    readyDocumentCount: counts.readyDocumentCount,
    createdAt: kb.createdAt,
    updatedAt: kb.updatedAt,
  };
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
    return toDocumentKbRow(created, { documentCount: 0, readyDocumentCount: 0 });
  } catch (error) {
    if (isUniqueViolation(error)) throw AppError.conflict('知识库名称已存在');
    throw error;
  }
}

export interface CreateCodeKnowledgeBaseInput {
  name: string;
  description?: string;
  createdBy: string;
  repoUrl: string;
  ref?: string;
}

export interface CreatedCodeKnowledgeBase {
  kb: KnowledgeBaseRowWithCounts;
  repository: CodeRepository;
}

export async function createCodeKnowledgeBase(
  db: Database,
  input: CreateCodeKnowledgeBaseInput,
): Promise<CreatedCodeKnowledgeBase> {
  const parsed = parseRepoUrl(input.repoUrl);
  const ref = parseRepoRef(input.ref);
  await assertNameAvailable(db, input.name);

  try {
    return await db.transaction(async (tx) => {
      const [kb] = await tx
        .insert(knowledgeBases)
        .values({
          name: input.name,
          description: input.description ?? null,
          type: 'code',
          createdBy: input.createdBy,
        })
        .returning();
      if (!kb) throw new Error('failed to insert knowledge base');
      const [repository] = await tx
        .insert(codeRepositories)
        .values({
          kbId: kb.id,
          repoUrl: parsed.repoUrl,
          owner: parsed.owner,
          name: parsed.name,
          ref,
          createdBy: input.createdBy,
        })
        .returning();
      if (!repository) throw new Error('failed to insert code repository');
      return {
        kb: {
          id: kb.id,
          name: kb.name,
          description: kb.description,
          type: 'code',
          repository: toCodeRepositorySummary(repository),
          documentCount: 0,
          readyDocumentCount: 0,
          createdAt: kb.createdAt,
          updatedAt: kb.updatedAt,
        },
        repository,
      };
    });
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
    .returning({ id: knowledgeBases.id, type: knowledgeBases.type });
  if (!deleted) throw AppError.notFound('知识库不存在');

  if (deleted.type !== 'code') {
    await rm(path.join(uploadDir, kbId), { recursive: true, force: true }).catch(() => {});
  }
}
