import { parseDocument } from 'htmlparser2';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import type { ParsedBlock } from './chunker.js';

interface HtmlNode {
  type: string;
  data?: string;
  name?: string;
  children?: HtmlNode[];
}

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export class EmptyTextError extends Error {
  constructor() {
    super('未提取到文本');
    this.name = 'EmptyTextError';
  }
}

export interface ParsedDocument {
  blocks: ParsedBlock[];
  pageCount: number | null;
}

export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function parsePdf(buffer: Buffer): Promise<ParsedDocument> {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { totalPages, text } = await extractText(pdf, { mergePages: false });

  const blocks: ParsedBlock[] = [];
  text.forEach((pageText, index) => {
    const normalized = normalizeText(pageText);
    if (normalized) {
      blocks.push({ text: normalized, page: index + 1, headingPath: null });
    }
  });

  if (blocks.length === 0) throw new EmptyTextError();
  return { blocks, pageCount: totalPages };
}

function textOf(node: HtmlNode): string {
  if (node.type === 'text') return node.data ?? '';
  if (node.children) {
    return node.children.map((child) => textOf(child)).join('');
  }
  return '';
}

const BLOCK_TAGS = new Set(['p', 'li', 'blockquote', 'pre', 'td', 'th']);
const HEADING_TAG = /^h([1-6])$/;

function walkDocxNodes(
  nodes: HtmlNode[],
  state: { headingStack: string[]; path: string | null },
  blocks: ParsedBlock[],
): void {
  for (const node of nodes) {
    if (node.type === 'text') {
      const text = normalizeText(node.data ?? '');
      if (text) blocks.push({ text, headingPath: state.path });
      continue;
    }
    if (node.type !== 'tag') continue;

    const tag = (node.name ?? '').toLowerCase();

    const headingMatch = HEADING_TAG.exec(tag);
    if (headingMatch) {
      const level = Number(headingMatch[1]);
      const headingText = normalizeText(textOf(node));
      state.headingStack.length = Math.max(state.headingStack.length, level);
      for (let i = level; i < state.headingStack.length; i += 1) {
        state.headingStack[i] = '';
      }
      state.headingStack[level - 1] = headingText;
      state.path = state.headingStack.filter(Boolean).join(' > ') || null;
      continue;
    }

    if (BLOCK_TAGS.has(tag)) {
      const text = normalizeText(textOf(node));
      if (text) blocks.push({ text, headingPath: state.path });
      continue;
    }

    walkDocxNodes(node.children ?? [], state, blocks);
  }
}

async function parseDocx(buffer: Buffer): Promise<ParsedDocument> {
  const { value: html } = await mammoth.convertToHtml({ buffer });
  const document = parseDocument(html, { decodeEntities: true }) as unknown as {
    children: HtmlNode[];
  };
  const blocks: ParsedBlock[] = [];
  walkDocxNodes(document.children, { headingStack: [], path: null }, blocks);
  if (blocks.length === 0) throw new EmptyTextError();
  return { blocks, pageCount: null };
}

export async function parseDocumentFile(buffer: Buffer, mimeType: string): Promise<ParsedDocument> {
  if (mimeType === PDF_MIME) return parsePdf(buffer);
  if (mimeType === DOCX_MIME) return parseDocx(buffer);
  throw new Error(`不支持的文件类型: ${mimeType}`);
}
