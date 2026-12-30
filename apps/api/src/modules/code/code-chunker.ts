import { estimateTokens } from '../../lib/token-estimate.js';
import type { ChunkOptions } from '../ingestion/chunker.js';
import type { CodeLanguage } from './file-filter.js';
import {
  analyzeCode,
  type CodeDeclaration,
  type CodeImportDef,
  type SymbolKind,
} from './tree-sitter.js';

export interface CodeChunkDraft {
  content: string;
  tokenCount: number;
  page: null;
  headingPath: string | null;
  language: CodeLanguage;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
  startLine: number;
  endLine: number;
}

export interface CodeSymbolDraft {
  name: string;
  qualifiedName: string;
  kind: Exclude<SymbolKind, 'module'>;
  language: CodeLanguage;
  startLine: number;
  endLine: number;
  /** Index in the returned chunks array of the first chunk of this declaration. */
  chunkIndex: number;
}

export interface CodeChunkResult {
  chunks: CodeChunkDraft[];
  symbols: CodeSymbolDraft[];
  imports: CodeImportDef[];
}

/** Splits a line range into token-bounded windows that overlap by a few trailing lines. */
function windowLines(
  lines: string[],
  firstLine: number,
  maxTokens: number,
  overlapTokens: number,
): Array<{ content: string; startLine: number; endLine: number }> {
  const result: Array<{ content: string; startLine: number; endLine: number }> = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let tokens = 0;
    let content = '';
    while (end < lines.length) {
      const line = lines[end]!;
      const nextTokens = tokens + estimateTokens(line) + (end > start ? 1 : 0);
      if (end > start && nextTokens > maxTokens) break;
      tokens = nextTokens;
      content = end === start ? line : `${content}\n${line}`;
      end += 1;
      if (tokens >= maxTokens) break;
    }
    if (end === start) {
      // Single line longer than the budget: emit it as-is so progress is guaranteed.
      end = start + 1;
      content = lines[start]!;
    }
    result.push({
      content,
      startLine: firstLine + start,
      endLine: firstLine + end - 1,
    });
    if (end >= lines.length) break;

    let carry = 0;
    let nextStart = end;
    if (overlapTokens > 0) {
      while (nextStart > start) {
        const prevTokens = estimateTokens(lines[nextStart - 1]!) + 1;
        if (carry + prevTokens > overlapTokens) break;
        carry += prevTokens;
        nextStart -= 1;
      }
      if (nextStart === start) nextStart = end; // never re-emit an identical window
    }
    start = nextStart;
  }
  return result;
}

function makeChunk(params: {
  lines: string[];
  startLine: number;
  endLine: number;
  headingPath: string | null;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
  language: CodeLanguage;
}): CodeChunkDraft | null {
  const content = params.lines.slice(params.startLine - 1, params.endLine).join('\n');
  if (!content.trim()) return null;
  return {
    content,
    tokenCount: estimateTokens(content),
    page: null,
    headingPath: params.headingPath,
    language: params.language,
    symbolName: params.symbolName,
    symbolKind: params.symbolKind,
    startLine: params.startLine,
    endLine: params.endLine,
  };
}

interface EmitContext {
  lines: string[];
  language: CodeLanguage;
  options: ChunkOptions;
  chunks: CodeChunkDraft[];
}

/** Emits one or more chunks for a declaration line range, splitting when oversize. */
function emitDeclarationRange(
  ctx: EmitContext,
  range: { startLine: number; endLine: number },
  meta: { headingPath: string | null; symbolName: string | null; symbolKind: SymbolKind | null },
): number {
  const startLine = Math.max(1, Math.min(range.startLine, ctx.lines.length));
  const endLine = Math.max(startLine, Math.min(range.endLine, ctx.lines.length));
  const rangeLines = ctx.lines.slice(startLine - 1, endLine);
  const content = rangeLines.join('\n');
  const firstIndex = ctx.chunks.length;

  if (estimateTokens(content) <= ctx.options.maxTokens) {
    const chunk = makeChunk({
      lines: ctx.lines,
      startLine,
      endLine,
      ...meta,
      language: ctx.language,
    });
    if (chunk) ctx.chunks.push(chunk);
    return firstIndex;
  }

  const windows = windowLines(
    rangeLines,
    startLine,
    ctx.options.maxTokens,
    ctx.options.overlapTokens,
  );
  for (const win of windows) {
    const chunk = makeChunk({
      lines: ctx.lines,
      startLine: win.startLine,
      endLine: win.endLine,
      ...meta,
      language: ctx.language,
    });
    if (chunk) ctx.chunks.push(chunk);
  }
  return firstIndex;
}

function breadcrumb(qualifiedName: string): string {
  return qualifiedName.split('.').join(' > ');
}

function buildFromAnalysis(
  lines: string[],
  language: CodeLanguage,
  options: ChunkOptions,
  declarations: CodeDeclaration[],
): { chunks: CodeChunkDraft[]; symbols: CodeSymbolDraft[] } {
  const ctx: EmitContext = { lines, language, options, chunks: [] };
  const symbols: CodeSymbolDraft[] = [];
  const covered = new Uint8Array(lines.length + 1); // 1-based line coverage

  const valid = declarations.filter(
    (d) => d.startLine >= 1 && d.endLine >= d.startLine && d.startLine <= lines.length,
  );
  const topLevel = valid.filter((d) => !d.container).sort((a, b) => a.startLine - b.startLine);
  const methodsByClass = new Map<string, CodeDeclaration[]>();
  for (const decl of valid) {
    if (!decl.container) continue;
    const list = methodsByClass.get(decl.container) ?? [];
    list.push(decl);
    methodsByClass.set(decl.container, list);
  }
  for (const list of methodsByClass.values()) list.sort((a, b) => a.startLine - b.startLine);

  for (const decl of topLevel) {
    const endLine = Math.min(decl.endLine, lines.length);
    for (let line = decl.startLine; line <= endLine; line += 1) covered[line] = 1;

    if (decl.kind === 'class') {
      const methods = (methodsByClass.get(decl.name) ?? []).filter(
        (m) => m.startLine >= decl.startLine && m.endLine <= decl.endLine,
      );
      if (methods.length === 0) {
        const chunkIndex = emitDeclarationRange(
          ctx,
          { startLine: decl.startLine, endLine },
          { headingPath: breadcrumb(decl.qualifiedName), symbolName: decl.name, symbolKind: 'class' },
        );
        symbols.push({
          name: decl.name,
          qualifiedName: decl.qualifiedName,
          kind: 'class',
          language,
          startLine: decl.startLine,
          endLine,
          chunkIndex,
        });
        continue;
      }

      const firstMethodStart = methods[0]!.startLine;
      let headerEnd = Math.max(decl.startLine, firstMethodStart - 1);
      const headerText = lines
        .slice(decl.startLine - 1, headerEnd)
        .join('\n')
        .replace(/[{}\s]/g, '');
      if (!headerText) headerEnd = decl.startLine;
      const classChunkIndex = emitDeclarationRange(
        ctx,
        { startLine: decl.startLine, endLine: headerEnd },
        { headingPath: breadcrumb(decl.qualifiedName), symbolName: decl.name, symbolKind: 'class' },
      );
      symbols.push({
        name: decl.name,
        qualifiedName: decl.qualifiedName,
        kind: 'class',
        language,
        startLine: decl.startLine,
        endLine,
        chunkIndex: classChunkIndex,
      });

      for (const method of methods) {
        const methodEnd = Math.min(method.endLine, lines.length);
        const chunkIndex = emitDeclarationRange(
          ctx,
          { startLine: method.startLine, endLine: methodEnd },
          {
            headingPath: breadcrumb(method.qualifiedName),
            symbolName: method.name,
            symbolKind: 'method',
          },
        );
        symbols.push({
          name: method.name,
          qualifiedName: method.qualifiedName,
          kind: 'method',
          language,
          startLine: method.startLine,
          endLine: methodEnd,
          chunkIndex,
        });
      }
      continue;
    }

    const chunkIndex = emitDeclarationRange(
      ctx,
      { startLine: decl.startLine, endLine },
      {
        headingPath: breadcrumb(decl.qualifiedName),
        symbolName: decl.name,
        symbolKind: decl.kind,
      },
    );
    symbols.push({
      name: decl.name,
      qualifiedName: decl.qualifiedName,
      kind: decl.kind,
      language,
      startLine: decl.startLine,
      endLine,
      chunkIndex,
    });
  }
  symbols.sort((a, b) => a.startLine - b.startLine || a.name.localeCompare(b.name));

  // Module-level leftovers (imports, constants, side-effect statements) grouped into line windows.
  const moduleRanges: Array<{ start: number; end: number }> = [];
  let runStart: number | null = null;
  for (let line = 1; line <= lines.length; line += 1) {
    if (!covered[line]) {
      runStart ??= line;
    } else if (runStart !== null) {
      moduleRanges.push({ start: runStart, end: line - 1 });
      runStart = null;
    }
  }
  if (runStart !== null) moduleRanges.push({ start: runStart, end: lines.length });

  for (const range of moduleRanges) {
    const runLines = lines.slice(range.start - 1, range.end);
    if (estimateTokens(runLines.join('\n')) < 8) continue;
    const windows = windowLines(runLines, range.start, options.maxTokens, options.overlapTokens);
    for (const win of windows) {
      const chunk = makeChunk({
        lines,
        startLine: win.startLine,
        endLine: win.endLine,
        headingPath: null,
        symbolName: null,
        symbolKind: 'module',
        language,
      });
      if (chunk) ctx.chunks.push(chunk);
    }
  }

  return { chunks: ctx.chunks, symbols };
}

function buildFallback(
  lines: string[],
  language: CodeLanguage,
  options: ChunkOptions,
): { chunks: CodeChunkDraft[]; symbols: CodeSymbolDraft[] } {
  const chunks: CodeChunkDraft[] = [];
  const windows = windowLines(lines, 1, options.maxTokens, options.overlapTokens);
  for (const win of windows) {
    const chunk = makeChunk({
      lines,
      startLine: win.startLine,
      endLine: win.endLine,
      headingPath: null,
      symbolName: null,
      symbolKind: 'module',
      language,
    });
    if (chunk) chunks.push(chunk);
  }
  return { chunks, symbols: [] };
}

export interface ChunkCodeFileInput {
  language: CodeLanguage;
  content: string;
  options: ChunkOptions;
}

export async function chunkCodeFile(input: ChunkCodeFileInput): Promise<CodeChunkResult> {
  const { language, content, options } = input;
  const lines = content.split('\n');
  const analysis = await analyzeCode(language, content);

  if (!analysis.usable) {
    return { ...buildFallback(lines, language, options), imports: [] };
  }

  const { chunks, symbols } = buildFromAnalysis(lines, language, options, analysis.declarations);
  if (chunks.length === 0) {
    return { ...buildFallback(lines, language, options), imports: analysis.imports };
  }
  return { chunks, symbols, imports: analysis.imports };
}
