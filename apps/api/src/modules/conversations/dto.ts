import { z } from 'zod';

export const citationDtoSchema = z.object({
  rank: z.number().int(),
  chunkId: z.uuid().nullable(),
  documentId: z.uuid().nullable(),
  documentName: z.string(),
  page: z.number().int().nullable(),
  headingPath: z.string().nullable(),
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  snippet: z.string(),
  score: z.number(),
});

export const messageDtoSchema = z.object({
  id: z.uuid(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  status: z.enum(['completed', 'interrupted', 'failed']),
  model: z.string().nullable(),
  errorMessage: z.string().nullable(),
  citations: z.array(citationDtoSchema),
  createdAt: z.iso.datetime(),
});

export const conversationSummaryDtoSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const conversationDetailDtoSchema = conversationSummaryDtoSchema.extend({
  messages: z.array(messageDtoSchema),
});

export type CitationDto = z.infer<typeof citationDtoSchema>;
export type MessageDto = z.infer<typeof messageDtoSchema>;
export type ConversationSummaryDto = z.infer<typeof conversationSummaryDtoSchema>;
export type ConversationDetailDto = z.infer<typeof conversationDetailDtoSchema>;

export interface ConversationSummaryRow {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

export function toConversationSummaryDto(row: ConversationSummaryRow): ConversationSummaryDto {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
