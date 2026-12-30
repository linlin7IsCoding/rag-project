import { tool } from 'langchain';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import type { EmbeddingProvider } from '../ingestion/embedder.js';
import { hybridSearch, type RetrievalResult } from '../retrieval/search.js';
import type { CitationRegistry } from './citation-registry.js';
import { EMPTY_TOOL_RESULT, TOOL_LIMIT_MESSAGE } from './prompt.js';

export const RETRIEVAL_TOOL_NAME = 'search_knowledge_base';

export interface RetrievalToolDeps {
  db: Database;
  embedder: EmbeddingProvider;
  kbIds: string[];
  topK: number;
  maxCalls: number;
  registry: CitationRegistry;
}

export function formatLocation(
  result: Pick<
    RetrievalResult,
    'page' | 'headingPath' | 'startLine' | 'endLine' | 'symbolKind' | 'symbolName'
  >,
): string {
  return formatLocator(result);
}

export function formatCodeLocation(result: Pick<
  RetrievalResult,
  'documentName' | 'page' | 'headingPath' | 'startLine' | 'endLine' | 'symbolKind' | 'symbolName'
>): string {
  if (result.startLine !== null) {
    const range =
      result.endLine !== null && result.endLine !== result.startLine
        ? `${result.startLine}-${result.endLine}`
        : `${result.startLine}`;
    const symbol = result.symbolName
      ? ` · ${result.symbolKind ?? 'symbol'} ${result.symbolName}`
      : '';
    return `${result.documentName}:${range}${symbol}`;
  }
  return `《${result.documentName}》${formatLocator(result)}`;
}

function formatLocator(
  result: Pick<
    RetrievalResult,
    'page' | 'headingPath' | 'startLine' | 'endLine' | 'symbolKind' | 'symbolName'
  >,
): string {
  const parts: string[] = [];
  if (result.page !== null) parts.push(`第 ${result.page} 页`);
  if (result.startLine !== null) {
    const range =
      result.endLine !== null && result.endLine !== result.startLine
        ? `${result.startLine}-${result.endLine}`
        : `${result.startLine}`;
    parts.push(`第 ${range} 行`);
  }
  if (result.headingPath) parts.push(result.headingPath);
  return parts.join(' / ');
}

export function formatSearchResults(
  results: RetrievalResult[],
  registry: CitationRegistry,
): string {
  if (results.length === 0) return EMPTY_TOOL_RESULT;

  const entries = results.map((result) => {
    const citation = registry.register(result);
    const source =
      result.sourceType === 'github'
        ? formatCodeLocation(result)
        : (() => {
            const location = formatLocation(result);
            return location
              ? `《${result.documentName}》${location}`
              : `《${result.documentName}》`;
          })();
    return `[${citation.rank}] 来源：${source}\n${result.content}`;
  });
  return `共命中 ${results.length} 条相关内容：\n\n${entries.join('\n\n')}`;
}

export function createRetrievalTool(deps: RetrievalToolDeps) {
  let calls = 0;

  return tool(
    async ({ query }) => {
      if (calls >= deps.maxCalls) return TOOL_LIMIT_MESSAGE;
      calls += 1;

      const results = await hybridSearch(
        { db: deps.db, embedder: deps.embedder },
        { query, kbIds: deps.kbIds, topK: deps.topK },
      );
      return formatSearchResults(results, deps.registry);
    },
    {
      name: RETRIEVAL_TOOL_NAME,
      description:
        '在所选知识库（文档与代码）中检索与问题相关的片段。返回按相关度排序的编号片段（[1]、[2]…），代码片段带“路径:起止行 · 类型 符号名”来源；回答时必须依据这些片段并用相同编号标注引用。',
      schema: z.object({
        query: z
          .string()
          .min(1)
          .max(2000)
          .describe('用于检索的查询语句，可以是对用户问题的改写或关键词'),
      }),
    },
  );
}
