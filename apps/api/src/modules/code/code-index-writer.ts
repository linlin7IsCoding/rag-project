import { eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chunks, codeImports, codeSymbols, documents } from '../../db/schema.js';
import type { CodeChunkDraft, CodeSymbolDraft } from './code-chunker.js';
import { segmentCodeForTsv } from './code-tsv.js';
import type { CodeImportDef } from './tree-sitter.js';

export interface CodeChunkToWrite extends CodeChunkDraft {
  embedding: number[];
}

export interface ReplaceCodeFileIndexInput {
  documentId: string;
  kbId: string;
  lineCount: number;
  chunks: CodeChunkToWrite[];
  symbols: CodeSymbolDraft[];
  imports: CodeImportDef[];
  resolveImportedDocumentId: (specifier: string) => string | null;
}

const INSERT_BATCH_SIZE = 100;

/**
 * Atomically replaces a code file's chunks, symbols and imports, then marks the document ready.
 * Returns false (and writes nothing) when the document was deleted in the meantime.
 */
export async function replaceCodeFileIndex(
  db: Database,
  input: ReplaceCodeFileIndexInput,
): Promise<boolean> {
  const { documentId, kbId, lineCount, chunks: drafts, symbols, imports } = input;

  return db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, documentId))
      .for('update');
    if (locked.length === 0) return false;

    await tx.delete(chunks).where(eq(chunks.documentId, documentId));

    const chunkIdByIndex = new Map<number, string>();
    const rows = drafts.map((draft, index) => ({
      documentId,
      kbId,
      chunkIndex: index,
      content: draft.content,
      contentTsv: sql`to_tsvector('simple', ${segmentCodeForTsv(
        [draft.headingPath, draft.symbolName, draft.symbolKind, draft.content]
          .filter(Boolean)
          .join('\n'),
      )})`,
      tokenCount: draft.tokenCount,
      page: null,
      headingPath: draft.headingPath,
      language: draft.language,
      symbolName: draft.symbolName,
      symbolKind: draft.symbolKind,
      startLine: draft.startLine,
      endLine: draft.endLine,
      embedding: draft.embedding,
    }));

    for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
      const inserted = await tx
        .insert(chunks)
        .values(rows.slice(i, i + INSERT_BATCH_SIZE))
        .returning({ id: chunks.id, chunkIndex: chunks.chunkIndex });
      for (const row of inserted) chunkIdByIndex.set(row.chunkIndex, row.id);
    }

    const symbolRows = symbols
      .map((symbol) => {
        const chunkId = chunkIdByIndex.get(symbol.chunkIndex);
        if (!chunkId) return null;
        return {
          kbId,
          documentId,
          chunkId,
          name: symbol.name,
          qualifiedName: symbol.qualifiedName,
          kind: symbol.kind,
          language: symbol.language,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    for (let i = 0; i < symbolRows.length; i += INSERT_BATCH_SIZE) {
      await tx.insert(codeSymbols).values(symbolRows.slice(i, i + INSERT_BATCH_SIZE));
    }

    const importRows = imports.map((item) => ({
      kbId,
      fromDocumentId: documentId,
      specifier: item.specifier,
      importedNames: item.importedNames,
      resolvedDocumentId: input.resolveImportedDocumentId(item.specifier),
      isTypeOnly: item.isTypeOnly,
      line: item.line,
    }));
    for (let i = 0; i < importRows.length; i += INSERT_BATCH_SIZE) {
      await tx.insert(codeImports).values(importRows.slice(i, i + INSERT_BATCH_SIZE));
    }

    await tx
      .update(documents)
      .set({
        status: 'ready',
        chunkCount: drafts.length,
        lineCount,
        pageCount: null,
        errorMessage: null,
        processedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(documents.id, documentId));

    return true;
  });
}
