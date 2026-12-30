import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chunks, documents } from '../../db/schema.js';
import { segmentForTsv } from './jieba.js';

export interface ChunkToWrite {
  content: string;
  tokenCount: number;
  page: number | null;
  headingPath: string | null;
  embedding: number[];
}

export interface ReplaceDocumentChunksInput {
  documentId: string;
  kbId: string;
  chunks: ChunkToWrite[];
  pageCount: number | null;
}

const INSERT_BATCH_SIZE = 100;

/**
 * Atomically replaces a document's chunks and marks it ready.
 * Returns false (and writes nothing) when the document was deleted in the meantime.
 */
export async function replaceDocumentChunks(
  db: Database,
  input: ReplaceDocumentChunksInput,
): Promise<boolean> {
  const { documentId, kbId, chunks: drafts, pageCount } = input;

  return db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, documentId))
      .for('update');

    if (locked.length === 0) return false;

    await tx.delete(chunks).where(eq(chunks.documentId, documentId));

    const rows = drafts.map((draft, index) => ({
      documentId,
      kbId,
      chunkIndex: index,
      content: draft.content,
      contentTsv: sql`to_tsvector('simple', ${segmentForTsv(draft.content)})`,
      tokenCount: draft.tokenCount,
      page: draft.page,
      headingPath: draft.headingPath,
      embedding: draft.embedding,
    }));

    for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
      await tx.insert(chunks).values(rows.slice(i, i + INSERT_BATCH_SIZE));
    }

    await tx
      .update(documents)
      .set({
        status: 'ready',
        chunkCount: drafts.length,
        pageCount,
        errorMessage: null,
        processedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(documents.id, documentId));

    return true;
  });
}
