import { estimateTokens, sliceByTokens } from '../../lib/token-estimate.js';

export interface ParsedBlock {
  text: string;
  page?: number | null;
  headingPath?: string | null;
}

export interface ChunkDraft {
  content: string;
  tokenCount: number;
  page: number | null;
  headingPath: string | null;
}

export interface ChunkOptions {
  targetTokens: number;
  maxTokens: number;
  overlapTokens: number;
}

interface Unit {
  text: string;
  tokens: number;
}

const SENTENCE_BOUNDARY = /(?<=[。！？!?；;…\n])/;

function splitIntoSentences(text: string): string[] {
  return text
    .split(SENTENCE_BOUNDARY)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Split an oversized sentence into pieces each within budget, preferring punctuation/whitespace cuts. */
function splitOversized(unit: string, budgetTokens: number): string[] {
  if (estimateTokens(unit) <= budgetTokens) return [unit];

  const pieces: string[] = [];
  let rest = unit;
  while (rest.length > 0) {
    if (estimateTokens(rest) <= budgetTokens) {
      pieces.push(rest);
      break;
    }
    const slice = sliceByTokens(rest, budgetTokens);
    let cut = slice.length;
    // Prefer a softer cut at whitespace/comma near the end of the slice.
    const softBreak = Math.max(
      slice.lastIndexOf('，'),
      slice.lastIndexOf(','),
      slice.lastIndexOf(' '),
      slice.lastIndexOf('、'),
    );
    if (softBreak > Math.floor(slice.length * 0.6)) {
      cut = softBreak + 1;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece.length > 0) pieces.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  return pieces;
}

function buildPrefix(headingPath: string | null, maxTokens: number): string {
  if (!headingPath) return '';
  const budget = Math.max(1, Math.floor(maxTokens / 4));
  const truncated = sliceByTokens(headingPath, budget);
  return `【${truncated}】\n`;
}

function selectOverlap(units: Unit[], overlapTokens: number): Unit[] {
  if (overlapTokens <= 0) return [];
  const picked: Unit[] = [];
  let total = 0;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i]!;
    if (total + unit.tokens > overlapTokens) break;
    picked.unshift(unit);
    total += unit.tokens;
  }
  return picked;
}

interface Group {
  headingPath: string | null;
  page: number | null;
  blocks: ParsedBlock[];
}

function groupBlocks(blocks: ParsedBlock[]): Group[] {
  const groups: Group[] = [];
  for (const block of blocks) {
    const text = block.text.trim();
    if (!text) continue;
    const headingPath = block.headingPath ?? null;
    const page = block.page ?? null;
    const last = groups[groups.length - 1];
    if (last && last.headingPath === headingPath && last.page === page) {
      last.blocks.push({ ...block, text });
    } else {
      groups.push({ headingPath, page, blocks: [{ ...block, text }] });
    }
  }
  return groups;
}

export function chunkBlocks(blocks: ParsedBlock[], options: ChunkOptions): ChunkDraft[] {
  const { targetTokens, maxTokens, overlapTokens } = options;
  if (maxTokens < 1) throw new Error('maxTokens 必须大于 0');
  if (targetTokens > maxTokens) throw new Error('targetTokens 不能大于 maxTokens');
  if (overlapTokens >= maxTokens) throw new Error('overlapTokens 必须小于 maxTokens');

  const drafts: ChunkDraft[] = [];

  for (const group of groupBlocks(blocks)) {
    const prefix = buildPrefix(group.headingPath, maxTokens);
    const prefixTokens = estimateTokens(prefix);
    const budgetTokens = maxTokens - prefixTokens;
    if (budgetTokens < 1) continue;

    const units: Unit[] = [];
    for (const block of group.blocks) {
      for (const sentence of splitIntoSentences(block.text)) {
        for (const piece of splitOversized(sentence, budgetTokens)) {
          units.push({ text: piece, tokens: estimateTokens(piece) });
        }
      }
    }
    if (units.length === 0) continue;

    const flush = (chunkUnits: Unit[]) => {
      const body = chunkUnits.map((u) => u.text).join('');
      const content = `${prefix}${body}`.trim();
      if (!content || content === prefix.trim()) return;
      drafts.push({
        content,
        tokenCount: estimateTokens(content),
        page: group.page,
        headingPath: group.headingPath,
      });
    };

    let current: Unit[] = [];
    let currentTokens = 0;
    let lastEmitted: Unit[] = [];

    const flushCurrent = () => {
      if (current.length === 0) return;
      flush(current);
      lastEmitted = current;
      current = [];
      currentTokens = 0;
    };

    for (const unit of units) {
      const wouldExceed = currentTokens + unit.tokens > budgetTokens;
      const reachedTarget = currentTokens >= targetTokens;
      if (current.length > 0 && (wouldExceed || reachedTarget)) {
        flushCurrent();
      }
      if (current.length === 0 && lastEmitted.length > 0) {
        const overlap = selectOverlap(
          lastEmitted,
          Math.min(overlapTokens, budgetTokens - unit.tokens),
        );
        const overlapUsed = overlap.reduce((sum, u) => sum + u.tokens, 0);
        if (overlap.length > 0 && overlapUsed <= budgetTokens - unit.tokens) {
          current = [...overlap];
          currentTokens = overlapUsed;
        }
      }
      current.push(unit);
      currentTokens += unit.tokens;
    }
    flushCurrent();
  }

  return drafts;
}
