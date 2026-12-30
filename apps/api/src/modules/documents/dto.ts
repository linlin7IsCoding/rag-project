import { z } from 'zod';
import type { DocumentRow } from '../../db/schema.js';

export const documentStatusSchema = z.enum(['pending', 'processing', 'ready', 'failed']);

export const documentDtoSchema = z.object({
  id: z.uuid(),
  kbId: z.uuid(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  status: documentStatusSchema,
  errorMessage: z.string().nullable(),
  chunkCount: z.number().int(),
  pageCount: z.number().int().nullable(),
  sourceType: z.enum(['upload', 'github']),
  lineCount: z.number().int().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  processedAt: z.iso.datetime().nullable(),
});

export type DocumentDto = z.infer<typeof documentDtoSchema>;

export function toDocumentDto(row: DocumentRow): DocumentDto {
  return {
    id: row.id,
    kbId: row.kbId,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    status: row.status as DocumentDto['status'],
    errorMessage: row.errorMessage,
    chunkCount: row.chunkCount,
    pageCount: row.pageCount,
    sourceType: row.sourceType as DocumentDto['sourceType'],
    lineCount: row.lineCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    processedAt: row.processedAt ? row.processedAt.toISOString() : null,
  };
}
