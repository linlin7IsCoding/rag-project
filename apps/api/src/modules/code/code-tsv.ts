import { segmentForTsv } from '../ingestion/jieba.js';

const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/g;

function splitWords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .split(/[\s_$]+/)
    .filter(Boolean);
}

/** Raw identifiers from a query, lowercased, without splitting camelCase/snake_case parts. */
export function queryIdentifiers(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(IDENTIFIER)) {
    tokens.add(match[0].toLowerCase());
  }
  return [...tokens];
}

/** Original identifiers plus camelCase/snake_case/digit parts, all lowercased. */
export function identifierTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(IDENTIFIER)) {
    const identifier = match[0];
    tokens.push(identifier.toLowerCase());
    const parts = splitWords(identifier);
    if (parts.length > 1) {
      for (const part of parts) {
        tokens.push(part.toLowerCase());
      }
    }
  }
  return tokens;
}

/** TSV input for code chunks: CJK-aware segmentation plus identifier tokens. */
export function segmentCodeForTsv(text: string): string {
  const cjk = segmentForTsv(text);
  const identifiers = identifierTokens(text);
  return [cjk, identifiers.join(' ')].filter(Boolean).join(' ');
}

/** TSV input for queries against code and document chunks. */
export function segmentQueryForTsv(query: string): string {
  const cjk = segmentForTsv(query);
  const identifiers = identifierTokens(query);
  return [cjk, identifiers.join(' ')].filter(Boolean).join(' ');
}
