import { z } from 'zod';
import type { CodeRepository } from '../../db/schema.js';

export const codeRepositorySummarySchema = z.object({
  repoUrl: z.string(),
  owner: z.string(),
  name: z.string(),
  ref: z.string().nullable(),
  currentCommitSha: z.string().nullable(),
  status: z.enum(['pending', 'syncing', 'ready', 'failed']),
  errorMessage: z.string().nullable(),
  fileCount: z.number().int(),
  chunkCount: z.number().int(),
  lastSyncedAt: z.iso.datetime().nullable(),
});

export type CodeRepositorySummaryDto = z.infer<typeof codeRepositorySummarySchema>;

export function toCodeRepositorySummary(row: CodeRepository): CodeRepositorySummaryDto {
  return {
    repoUrl: row.repoUrl,
    owner: row.owner,
    name: row.name,
    ref: row.ref,
    currentCommitSha: row.currentCommitSha,
    status: row.status as CodeRepositorySummaryDto['status'],
    errorMessage: row.errorMessage,
    fileCount: row.fileCount,
    chunkCount: row.chunkCount,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
  };
}

export const knowledgeBaseDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  type: z.enum(['document', 'code']),
  repository: codeRepositorySummarySchema.nullable(),
  documentCount: z.number().int(),
  readyDocumentCount: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type KnowledgeBaseDto = z.infer<typeof knowledgeBaseDtoSchema>;

export interface KnowledgeBaseRowWithCounts {
  id: string;
  name: string;
  description: string | null;
  type: 'document' | 'code';
  repository: CodeRepositorySummaryDto | null;
  documentCount: number;
  readyDocumentCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export function toKnowledgeBaseDto(row: KnowledgeBaseRowWithCounts): KnowledgeBaseDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    type: row.type,
    repository: row.repository,
    documentCount: row.documentCount,
    readyDocumentCount: row.readyDocumentCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
