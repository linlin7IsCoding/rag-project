import type { RetrievalResult } from '../retrieval/search.js';

export const SNIPPET_MAX_LENGTH = 300;

export interface CitationSnapshot {
  rank: number;
  chunkId: string | null;
  documentId: string | null;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  startLine: number | null;
  endLine: number | null;
  snippet: string;
  score: number;
}

/**
 * Assigns globally incrementing `[n]` ranks to retrieved chunks within one answer.
 * Repeated hits for the same chunk keep their original rank.
 */
export class CitationRegistry {
  private readonly byChunkId = new Map<string, CitationSnapshot>();
  private readonly ordered: CitationSnapshot[] = [];

  register(result: RetrievalResult): CitationSnapshot {
    const existing = this.byChunkId.get(result.chunkId);
    if (existing) return existing;

    const snapshot: CitationSnapshot = {
      rank: this.ordered.length + 1,
      chunkId: result.chunkId,
      documentId: result.documentId,
      documentName: result.documentName,
      page: result.page,
      headingPath: result.headingPath,
      startLine: result.startLine,
      endLine: result.endLine,
      snippet: result.content.slice(0, SNIPPET_MAX_LENGTH),
      score: result.rrfScore,
    };
    this.byChunkId.set(result.chunkId, snapshot);
    this.ordered.push(snapshot);
    return snapshot;
  }

  get size(): number {
    return this.ordered.length;
  }

  get citations(): CitationSnapshot[] {
    return [...this.ordered];
  }

  /** Citations whose `[n]` marker actually appears in the final answer text. */
  referencedIn(text: string): CitationSnapshot[] {
    if (this.ordered.length === 0) return [];
    const ranks = new Set<number>();
    for (const match of text.matchAll(/\[(\d+)\]/g)) {
      ranks.add(Number(match[1]));
    }
    if (ranks.size === 0) return [];
    return this.ordered.filter((snapshot) => ranks.has(snapshot.rank));
  }
}
