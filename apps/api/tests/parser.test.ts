import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DOCX_MIME,
  EmptyTextError,
  PDF_MIME,
  parseDocumentFile,
} from '../src/modules/ingestion/parser.js';

const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const readFixture = (name: string) => readFile(path.join(fixturesDir, name));

describe('parseDocumentFile', () => {
  it('extracts PDF text per page with 1-based page numbers', async () => {
    const parsed = await parseDocumentFile(await readFixture('simple.pdf'), PDF_MIME);

    expect(parsed.pageCount).toBe(2);
    expect(parsed.blocks.map((b) => b.page)).toEqual([1, 2]);
    expect(parsed.blocks[0]!.text).toContain('RAG Knowledge Base Guide');
    expect(parsed.blocks[0]!.text).toContain('1024 dimensional vector');
    expect(parsed.blocks[1]!.text).toContain('Reciprocal rank fusion');
    expect(parsed.blocks[0]!.headingPath).toBeNull();
  });

  it('extracts DOCX paragraphs with their heading path', async () => {
    const parsed = await parseDocumentFile(await readFixture('simple.docx'), DOCX_MIME);

    expect(parsed.pageCount).toBeNull();
    expect(parsed.blocks).toHaveLength(4);

    expect(parsed.blocks[0]!.headingPath).toBe('第一章 概述');
    expect(parsed.blocks[0]!.text).toContain('知识库问答平台');

    expect(parsed.blocks[1]!.headingPath).toBe('第一章 概述 > 1.1 背景');
    expect(parsed.blocks[1]!.text).toContain('检索增强生成');

    expect(parsed.blocks[2]!.headingPath).toBe('第二章 使用说明');
    expect(parsed.blocks[3]!.headingPath).toBe('第二章 使用说明');
    expect(parsed.blocks.map((b) => b.page ?? null)).toEqual([null, null, null, null]);
  });

  it('throws EmptyTextError for a PDF without a text layer', async () => {
    await expect(parseDocumentFile(await readFixture('empty.pdf'), PDF_MIME)).rejects.toThrow(
      EmptyTextError,
    );
    await expect(parseDocumentFile(await readFixture('empty.pdf'), PDF_MIME)).rejects.toThrow(
      '未提取到文本',
    );
  });

  it('rejects unsupported MIME types', async () => {
    await expect(parseDocumentFile(Buffer.from('hello'), 'text/plain')).rejects.toThrow(
      '不支持的文件类型',
    );
  });
});
