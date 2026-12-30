import { z } from 'zod';

export const knowledgeBaseDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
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
    documentCount: row.documentCount,
    readyDocumentCount: row.readyDocumentCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
