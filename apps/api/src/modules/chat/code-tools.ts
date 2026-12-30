import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { tool } from 'langchain';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import {
  chunks,
  codeRepositories,
  codeSymbols,
  documents,
  knowledgeBases,
} from '../../db/schema.js';
import type { CitationRegistry } from './citation-registry.js';

export const READ_CODE_FILE_TOOL_NAME = 'read_code_file';
export const FIND_CODE_REFERENCES_TOOL_NAME = 'find_code_references';
export const CODE_TOOL_LIMIT_MESSAGE =
  '代码读取/引用查询次数已达上限，请基于已有资料回答或说明未找到。';

export interface CodeToolDeps {
  db: Database;
  kbIds: string[];
  maxCalls: number;
  maxReadLines: number;
  registry: CitationRegistry;
}

interface CodeTarget {
  documentId: string;
  path: string;
  rawContent: string | null;
  lineCount: number | null;
  kbId: string;
  kbName: string;
  owner: string;
  repoName: string;
  repoUrl: string;
}

interface ChunkRow {
  id: string;
  documentId: string;
  content: string;
  headingPath: string | null;
  language: string | null;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number | null;
  endLine: number | null;
}

async function loadCodeTargets(db: Database, kbIds: string[]): Promise<CodeTarget[]> {
  return db
    .select({
      documentId: documents.id,
      path: documents.filename,
      rawContent: documents.rawContent,
      lineCount: documents.lineCount,
      kbId: documents.kbId,
      kbName: knowledgeBases.name,
      owner: codeRepositories.owner,
      repoName: codeRepositories.name,
      repoUrl: codeRepositories.repoUrl,
    })
    .from(documents)
    .innerJoin(knowledgeBases, eq(knowledgeBases.id, documents.kbId))
    .innerJoin(codeRepositories, eq(codeRepositories.kbId, documents.kbId))
    .where(
      and(
        inArray(documents.kbId, kbIds),
        eq(documents.sourceType, 'github'),
        eq(documents.status, 'ready'),
      ),
    );
}

function matchesRepository(target: CodeTarget, repository: string | undefined): boolean {
  const needle = (repository ?? '').trim().toLowerCase();
  if (!needle) return true;
  const slug = `${target.owner}/${target.repoName}`.toLowerCase();
  const url = target.repoUrl.toLowerCase();
  return (
    slug === needle ||
    url === needle ||
    url === `https://github.com/${needle}` ||
    target.kbName.toLowerCase() === needle
  );
}

function repoLabel(target: CodeTarget): string {
  return `${target.owner}/${target.repoName}（知识库：${target.kbName}）`;
}

function normalizeLookupPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.?\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function countLines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

function splitFileLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function registerCodeChunk(
  registry: CitationRegistry,
  target: Pick<CodeTarget, 'path'>,
  chunk: ChunkRow,
): number {
  const snapshot = registry.register({
    chunkId: chunk.id,
    documentId: chunk.documentId,
    documentName: target.path,
    page: null,
    headingPath: chunk.headingPath,
    content: chunk.content,
    denseRank: null,
    sparseRank: null,
    rrfScore: 0,
    sourceType: 'github',
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    language: chunk.language,
    symbolName: chunk.symbolName,
    symbolKind: chunk.symbolKind,
  });
  return snapshot.rank;
}

function chunkRangeLabel(chunk: Pick<ChunkRow, 'startLine' | 'endLine'>): string {
  if (chunk.startLine === null) return '';
  if (chunk.endLine !== null && chunk.endLine !== chunk.startLine) {
    return `${chunk.startLine}-${chunk.endLine}`;
  }
  return `${chunk.startLine}`;
}

function chunkSymbolLabel(chunk: Pick<ChunkRow, 'headingPath' | 'symbolKind' | 'symbolName'>): string {
  if (!chunk.symbolName) return '';
  const qualified = chunk.headingPath ? chunk.headingPath.replace(/ > /g, '.') : chunk.symbolName;
  return ` · ${chunk.symbolKind ?? 'symbol'} ${qualified}`;
}

export function createCodeTools(deps: CodeToolDeps) {
  const budget = { used: 0 };

  function takeBudget(): boolean {
    if (budget.used >= deps.maxCalls) return false;
    budget.used += 1;
    return true;
  }

  const readCodeFile = tool(
    async ({ path: rawPath, startLine, endLine, repository }) => {
      if (!takeBudget()) return CODE_TOOL_LIMIT_MESSAGE;

      const lookupPath = normalizeLookupPath(rawPath);
      if (!lookupPath) return `未找到文件：${rawPath}（请提供仓库内相对路径）`;

      const targets = (await loadCodeTargets(deps.db, deps.kbIds)).filter((target) =>
        matchesRepository(target, repository),
      );
      if (targets.length === 0) return '所选知识库中没有可用的代码文件，或未匹配指定的仓库。';

      let matches = targets.filter((target) => target.path === lookupPath);
      if (matches.length === 0) {
        matches = targets.filter((target) => target.path.endsWith(`/${lookupPath}`));
      }
      if (matches.length === 0) {
        return `未找到文件：${lookupPath}（请确认已选择对应代码知识库且已同步）`;
      }
      if (matches.length > 1) {
        const options = matches.map((target) => `- ${repoLabel(target)}`).join('\n');
        return `文件 ${lookupPath} 在多个仓库中存在，请通过 repository 参数指定：\n${options}`;
      }

      const target = matches[0]!;
      if (target.rawContent === null) return `文件 ${target.path} 暂无内容。`;
      const lines = splitFileLines(target.rawContent);
      const lineCount = target.lineCount ?? countLines(target.rawContent);
      const maxLines = deps.maxReadLines;
      const header = `文件：${target.path}（${target.owner}/${target.repoName}，共 ${lineCount} 行）`;

      let rangeStart: number;
      let rangeEnd: number;
      if (startLine === undefined && endLine === undefined && lineCount > maxLines) {
        const symbols = await deps.db
          .select({
            name: codeSymbols.name,
            qualifiedName: codeSymbols.qualifiedName,
            kind: codeSymbols.kind,
            startLine: codeSymbols.startLine,
            endLine: codeSymbols.endLine,
          })
          .from(codeSymbols)
          .where(eq(codeSymbols.documentId, target.documentId))
          .orderBy(asc(codeSymbols.startLine));
        if (symbols.length > 0) {
          const outline = symbols
            .map(
              (symbol) =>
                `L${symbol.startLine}-${symbol.endLine} ${symbol.kind} ${symbol.qualifiedName}`,
            )
            .join('\n');
          return [
            header,
            `文件超过 ${maxLines} 行，先返回大纲；请用 startLine/endLine 读取具体代码段：`,
            outline,
          ].join('\n');
        }
        rangeStart = 1;
        rangeEnd = maxLines;
      } else {
        const requestedStart = startLine ?? 1;
        rangeStart = Math.max(1, Math.min(requestedStart, Math.max(1, lineCount)));
        const requestedEnd = endLine ?? rangeStart + maxLines - 1;
        rangeEnd = Math.max(rangeStart, Math.min(requestedEnd, Math.max(1, lineCount)));
        if (rangeEnd - rangeStart + 1 > maxLines) {
          rangeEnd = rangeStart + maxLines - 1;
        }
      }

      const numbered: string[] = [];
      for (let line = rangeStart; line <= rangeEnd; line += 1) {
        numbered.push(`${line}: ${lines[line - 1] ?? ''}`);
      }

      const covering = await deps.db
        .select({
          id: chunks.id,
          documentId: chunks.documentId,
          content: chunks.content,
          headingPath: chunks.headingPath,
          language: chunks.language,
          symbolName: chunks.symbolName,
          symbolKind: chunks.symbolKind,
          startLine: chunks.startLine,
          endLine: chunks.endLine,
        })
        .from(chunks)
        .where(
          and(
            eq(chunks.documentId, target.documentId),
            sql`coalesce(${chunks.startLine}, 1) <= ${rangeEnd}`,
            sql`coalesce(${chunks.endLine}, 2147483647) >= ${rangeStart}`,
          ),
        )
        .orderBy(asc(chunks.chunkIndex));

      const refLines: string[] = [];
      for (const chunk of covering) {
        const rank = registerCodeChunk(deps.registry, target, chunk);
        const range = chunkRangeLabel(chunk);
        refLines.push(
          `[${rank}] 来源：${target.path}${range ? `:${range}` : ''}${chunkSymbolLabel(chunk)}`,
        );
      }

      const output = [header, ...numbered];
      if (rangeEnd < lineCount) {
        output.push(
          `（已截断到第 ${rangeEnd} 行，可指定 startLine=${rangeEnd + 1} 继续读取）`,
        );
      }
      if (refLines.length > 0) {
        output.push('', '可引用片段：', ...refLines);
      }
      return output.join('\n');
    },
    {
      name: READ_CODE_FILE_TOOL_NAME,
      description:
        '读取所选代码知识库中某个文件的代码（带行号）。不传行范围且文件超过上限时返回文件大纲；返回结果会附带可引用的 [n] 片段编号。',
      schema: z.object({
        path: z.string().min(1).max(500).describe('仓库内相对路径，例如 apps/api/src/server.ts'),
        startLine: z.number().int().min(1).optional().describe('起始行（1-based，包含）'),
        endLine: z.number().int().min(1).optional().describe('结束行（1-based，包含）'),
        repository: z
          .string()
          .max(200)
          .optional()
          .describe('多个代码知识库存在同名文件时用于指定仓库，如 owner/repo 或知识库名'),
      }),
    },
  );

  const findCodeReferences = tool(
    async ({ symbol: rawSymbol, repository }) => {
      if (!takeBudget()) return CODE_TOOL_LIMIT_MESSAGE;

      const symbol = rawSymbol.trim().replace(/\(\)$/, '');
      const shortName = symbol.includes('.') ? symbol.slice(symbol.lastIndexOf('.') + 1) : symbol;
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(shortName)) {
        return `符号名不合法：${rawSymbol}（请提供单个标识符，如 createChatStream 或 Class.method）`;
      }

      const targets = (await loadCodeTargets(deps.db, deps.kbIds)).filter((target) =>
        matchesRepository(target, repository),
      );
      if (targets.length === 0) return '所选知识库中没有可用的代码文件，或未匹配指定的仓库。';
      const targetByDoc = new Map(targets.map((target) => [target.documentId, target]));
      const docIds = targets.map((target) => target.documentId);
      const symbolLower = symbol.toLowerCase();

      const defs = await deps.db
        .select({
          documentId: codeSymbols.documentId,
          chunkId: codeSymbols.chunkId,
          name: codeSymbols.name,
          qualifiedName: codeSymbols.qualifiedName,
          kind: codeSymbols.kind,
          startLine: codeSymbols.startLine,
          endLine: codeSymbols.endLine,
        })
        .from(codeSymbols)
        .where(
          and(
            inArray(codeSymbols.documentId, docIds),
            or(
              sql`lower(${codeSymbols.name}) = ${symbolLower}`,
              sql`lower(${codeSymbols.qualifiedName}) = ${symbolLower}`,
            ),
          ),
        )
        .orderBy(asc(codeSymbols.startLine))
        .limit(10);

      const defChunkIds = [...new Set(defs.map((def) => def.chunkId))];
      const defChunks = defChunkIds.length
        ? await deps.db
            .select({
              id: chunks.id,
              documentId: chunks.documentId,
              content: chunks.content,
              headingPath: chunks.headingPath,
              language: chunks.language,
              symbolName: chunks.symbolName,
              symbolKind: chunks.symbolKind,
              startLine: chunks.startLine,
              endLine: chunks.endLine,
            })
            .from(chunks)
            .where(inArray(chunks.id, defChunkIds))
        : [];
      const defChunkById = new Map(defChunks.map((chunk) => [chunk.id, chunk]));

      const escapedPg = shortName.replace(/([^A-Za-z0-9])/g, '\\$1');
      const pgPattern = `\\m${escapedPg}\\M`;
      const matchingChunks = await deps.db
        .select({
          id: chunks.id,
          documentId: chunks.documentId,
          chunkIndex: chunks.chunkIndex,
          content: chunks.content,
          headingPath: chunks.headingPath,
          language: chunks.language,
          symbolName: chunks.symbolName,
          symbolKind: chunks.symbolKind,
          startLine: chunks.startLine,
          endLine: chunks.endLine,
        })
        .from(chunks)
        .where(and(inArray(chunks.documentId, docIds), sql`${chunks.content} ~ ${pgPattern}`))
        .orderBy(asc(chunks.documentId), asc(chunks.chunkIndex))
        .limit(300);

      const jsEscaped = shortName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const jsPattern = new RegExp(`(?<![A-Za-z0-9_$])${jsEscaped}(?![A-Za-z0-9_$])`);
      const defRangesByDoc = new Map<string, Array<{ start: number; end: number }>>();
      for (const def of defs) {
        const list = defRangesByDoc.get(def.documentId) ?? [];
        list.push({ start: def.startLine, end: def.endLine });
        defRangesByDoc.set(def.documentId, list);
      }

      interface UsageItem {
        path: string;
        line: number;
        context: Array<{ line: number; text: string }>;
        chunk: ChunkRow;
        target: CodeTarget;
      }
      const usages: UsageItem[] = [];
      const seen = new Set<string>();
      let truncated = false;

      outer: for (const chunk of matchingChunks) {
        const target = targetByDoc.get(chunk.documentId);
        if (!target) continue;
        const lines = chunk.content.split('\n');
        const baseLine = chunk.startLine ?? 1;
        const defRanges = defRangesByDoc.get(chunk.documentId) ?? [];
        for (let index = 0; index < lines.length; index += 1) {
          const absoluteLine = baseLine + index;
          if (!jsPattern.test(lines[index]!)) continue;
          if (defRanges.some((range) => absoluteLine >= range.start && absoluteLine <= range.end)) {
            continue;
          }
          const key = `${target.path}:${absoluteLine}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (usages.length >= 20) {
            truncated = true;
            break outer;
          }
          const context: Array<{ line: number; text: string }> = [];
          for (let offset = -2; offset <= 2; offset += 1) {
            const lineIndex = index + offset;
            if (lineIndex < 0 || lineIndex >= lines.length) continue;
            context.push({ line: baseLine + lineIndex, text: lines[lineIndex]! });
          }
          usages.push({ path: target.path, line: absoluteLine, context, chunk, target });
        }
      }

      if (defs.length === 0 && usages.length === 0) {
        return `未找到符号 ${symbol} 的定义或使用位置。`;
      }

      const output: string[] = [
        `符号 ${symbol}：定义 ${defs.length} 处，使用 ${usages.length} 处${truncated ? '（仅展示前 20 处）' : ''}`,
      ];
      if (defs.length > 0) {
        output.push('定义：');
        for (const def of defs) {
          const target = targetByDoc.get(def.documentId);
          const chunk = defChunkById.get(def.chunkId);
          if (!target || !chunk) continue;
          const rank = registerCodeChunk(deps.registry, target, chunk);
          output.push(
            `- [${rank}] ${target.path}:${def.startLine}-${def.endLine} · ${def.kind} ${def.qualifiedName}`,
          );
        }
      }
      if (usages.length > 0) {
        output.push('使用位置：');
        for (const usage of usages) {
          const rank = registerCodeChunk(deps.registry, usage.target, usage.chunk);
          output.push(`- [${rank}] ${usage.path}:${usage.line}`);
          for (const ctx of usage.context) {
            output.push(`    ${ctx.line}: ${ctx.text}`);
          }
        }
      }
      return output.join('\n');
    },
    {
      name: FIND_CODE_REFERENCES_TOOL_NAME,
      description:
        '查找代码符号（函数/类/方法等）在所选代码知识库中的定义与使用位置（文件:行号 + 上下文），用于回答“在哪定义、被谁调用”等跨文件问题。结果附带可引用的 [n] 编号。',
      schema: z.object({
        symbol: z
          .string()
          .min(1)
          .max(200)
          .describe('符号名，如 createChatStream 或 ClassName.method'),
        repository: z
          .string()
          .max(200)
          .optional()
          .describe('多个代码知识库存在同名符号时用于指定仓库，如 owner/repo 或知识库名'),
      }),
    },
  );

  return [readCodeFile, findCodeReferences];
}
