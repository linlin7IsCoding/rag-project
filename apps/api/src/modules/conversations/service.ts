import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { citations, conversations, messages } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import {
  toConversationSummaryDto,
  type CitationDto,
  type ConversationDetailDto,
  type ConversationSummaryDto,
  type ConversationSummaryRow,
  type MessageDto,
} from './dto.js';

const summarySelection = {
  id: conversations.id,
  title: conversations.title,
  createdAt: conversations.createdAt,
  updatedAt: conversations.updatedAt,
};

export async function listConversations(
  db: Database,
  userId: string,
): Promise<ConversationSummaryDto[]> {
  const rows = await db
    .select(summarySelection)
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.updatedAt), desc(conversations.createdAt));
  return rows.map(toConversationSummaryDto);
}

async function requireOwnedConversation(
  db: Database,
  userId: string,
  conversationId: string,
): Promise<ConversationSummaryRow> {
  const [row] = await db
    .select(summarySelection)
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
    .limit(1);
  if (!row) throw AppError.notFound('会话不存在');
  return row;
}

export async function getConversationDetail(
  db: Database,
  userId: string,
  conversationId: string,
): Promise<ConversationDetailDto> {
  const conversation = await requireOwnedConversation(db, userId, conversationId);

  const messageRows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt));

  const messageIds = messageRows.map((row) => row.id);
  const citationRows = messageIds.length
    ? await db
        .select()
        .from(citations)
        .where(inArray(citations.messageId, messageIds))
        .orderBy(asc(citations.rank))
    : [];

  const citationsByMessage = new Map<string, CitationDto[]>();
  for (const row of citationRows) {
    const list = citationsByMessage.get(row.messageId) ?? [];
    list.push({
      rank: row.rank,
      chunkId: row.chunkId,
      documentId: row.documentId,
      documentName: row.documentName,
      page: row.page,
      headingPath: row.headingPath,
      startLine: row.startLine,
      endLine: row.endLine,
      snippet: row.snippet,
      score: row.score,
    });
    citationsByMessage.set(row.messageId, list);
  }

  const messageDtos: MessageDto[] = messageRows.map((row) => ({
    id: row.id,
    role: row.role as MessageDto['role'],
    content: row.content,
    status: row.status as MessageDto['status'],
    model: row.model,
    errorMessage: row.errorMessage,
    citations: citationsByMessage.get(row.id) ?? [],
    createdAt: row.createdAt.toISOString(),
  }));

  return { ...toConversationSummaryDto(conversation), messages: messageDtos };
}

export async function renameConversation(
  db: Database,
  userId: string,
  conversationId: string,
  title: string,
): Promise<ConversationSummaryDto> {
  const [updated] = await db
    .update(conversations)
    .set({ title })
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
    .returning(summarySelection);
  if (!updated) throw AppError.notFound('会话不存在');
  return toConversationSummaryDto(updated);
}

export async function deleteConversation(
  db: Database,
  userId: string,
  conversationId: string,
): Promise<void> {
  const [deleted] = await db
    .delete(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
    .returning({ id: conversations.id });
  if (!deleted) throw AppError.notFound('会话不存在');
}
