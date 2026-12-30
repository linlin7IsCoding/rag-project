import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../src/lib/token-estimate.js';
import { chunkBlocks, type ChunkOptions } from '../src/modules/ingestion/chunker.js';

const options: ChunkOptions = { targetTokens: 40, maxTokens: 60, overlapTokens: 20 };

describe('estimateTokens', () => {
  it('counts CJK characters as one token and other characters as four per token', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('chunkBlocks', () => {
  it('returns no chunks for empty input', () => {
    expect(chunkBlocks([], options)).toEqual([]);
    expect(chunkBlocks([{ text: '   ' }], options)).toEqual([]);
  });

  it('merges short blocks and never exceeds max tokens', () => {
    const blocks = Array.from({ length: 12 }, (_, i) => ({
      text: `第${i}句讲述检索流程。`,
      page: 1,
    }));
    const chunks = chunkBlocks(blocks, options);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(options.maxTokens);
      expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
      expect(chunk.page).toBe(1);
    }
  });

  it('prefixes the heading path and records it on the chunk', () => {
    const chunks = chunkBlocks(
      [{ text: '团队积累了大量的规范与说明文档。', headingPath: '第一章 概述 > 1.1 背景' }],
      options,
    );

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.headingPath).toBe('第一章 概述 > 1.1 背景');
    expect(chunks[0]!.content.startsWith('【第一章 概述 > 1.1 背景】\n')).toBe(true);
    expect(chunks[0]!.content).toContain('团队积累了大量的规范与说明文档。');
  });

  it('keeps chunks from different pages or headings separate', () => {
    const chunks = chunkBlocks(
      [
        { text: '第一页的内容。', page: 1 },
        { text: '第二页的内容。', page: 2 },
        { text: '另一章节的内容。', page: 2, headingPath: '第二章' },
      ],
      options,
    );

    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.page)).toEqual([1, 2, 2]);
    expect(chunks[2]!.headingPath).toBe('第二章');
  });

  it('overlaps adjacent chunks', () => {
    const sentences = Array.from(
      { length: 10 },
      (_, i) => `第${i}号句子讲述了知识库检索的完整流程。`,
    );
    const chunks = chunkBlocks([{ text: sentences.join(''), page: 1 }], {
      targetTokens: 30,
      maxTokens: 45,
      overlapTokens: 20,
    });

    expect(chunks.length).toBeGreaterThan(2);
    for (let i = 1; i < chunks.length; i += 1) {
      const previous = chunks[i - 1]!;
      const current = chunks[i]!;
      expect(current.tokenCount).toBeLessThanOrEqual(45);
      const previousSentences = previous.content.split(/(?<=。)/).filter(Boolean);
      const lastSentence = previousSentences[previousSentences.length - 1]!;
      // The tail of each chunk is carried into the next chunk.
      expect(current.content).toContain(lastSentence.trim());
    }
  });

  it('hard-splits an oversized sentence without punctuation', () => {
    const longSentence = '知'.repeat(500);
    const chunks = chunkBlocks([{ text: longSentence, page: 3 }], {
      targetTokens: 50,
      maxTokens: 80,
      overlapTokens: 0,
    });

    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(80);
      expect(chunk.page).toBe(3);
    }
    const totalChars = chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
    expect(totalChars).toBe(500);
  });

  it('truncates very long heading paths so they fit the budget', () => {
    const longHeading = '很长的标题'.repeat(60);
    const chunks = chunkBlocks([{ text: '正文内容。', headingPath: longHeading }], {
      targetTokens: 20,
      maxTokens: 40,
      overlapTokens: 5,
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.tokenCount).toBeLessThanOrEqual(40);
    expect(chunks[0]!.content.length).toBeLessThan(longHeading.length);
  });
});
