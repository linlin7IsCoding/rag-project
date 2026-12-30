import { createHash } from 'node:crypto';
import pLimit from 'p-limit';
import type { Env } from '../../config/env.js';

export interface EmbeddingProvider {
  embed(texts: string[]): Promise<number[][]>;
}

export class EmbeddingUpstreamError extends Error {
  constructor(
    message: string,
    readonly options: { retryable: boolean } = { retryable: true },
  ) {
    super(message);
    this.name = 'EmbeddingUpstreamError';
  }
}

function normalize(vector: number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

export interface SiliconFlowEmbeddingOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  dimensions: number;
  batchSize?: number;
  concurrency?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class SiliconFlowEmbeddingProvider implements EmbeddingProvider {
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly url: string;

  constructor(private readonly options: SiliconFlowEmbeddingOptions) {
    this.batchSize = options.batchSize ?? 32;
    this.concurrency = options.concurrency ?? 2;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 400;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.url = `${options.baseURL.replace(/\/+$/, '')}/embeddings`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      batches.push(texts.slice(i, i + this.batchSize));
    }

    const limit = pLimit(this.concurrency);
    const results = await Promise.all(
      batches.map((batch) => limit(() => this.embedBatchWithRetry(batch))),
    );

    const vectors = results.flat();
    for (const vector of vectors) {
      if (vector.length !== this.options.dimensions) {
        throw new EmbeddingUpstreamError(
          `嵌入维度不匹配：期望 ${this.options.dimensions}，实际 ${vector.length}`,
          { retryable: false },
        );
      }
    }
    return vectors.map(normalize);
  }

  private async embedBatchWithRetry(batch: string[]): Promise<number[][]> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        return await this.requestBatch(batch);
      } catch (error) {
        lastError = error;
        const retryable = error instanceof EmbeddingUpstreamError ? error.options.retryable : true;
        if (!retryable || attempt === this.maxRetries) break;
        await sleep(this.retryBaseDelayMs * 2 ** attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new EmbeddingUpstreamError('嵌入服务调用失败');
  }

  private async requestBatch(batch: string[]): Promise<number[][]> {
    if (!this.options.apiKey) {
      throw new EmbeddingUpstreamError('SILICONFLOW_API_KEY 未配置', { retryable: false });
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.options.model,
          input: batch,
          encoding_format: 'float',
        }),
      });
    } catch (error) {
      throw new EmbeddingUpstreamError(
        `嵌入服务网络错误：${error instanceof Error ? error.message : '未知错误'}`,
        { retryable: true },
      );
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new EmbeddingUpstreamError(
        `嵌入服务返回 ${res.status}${detail ? `：${detail.slice(0, 200)}` : ''}`,
        { retryable: res.status === 429 || res.status >= 500 },
      );
    }

    const json = (await res.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
    };
    if (!Array.isArray(json.data) || json.data.length !== batch.length) {
      throw new EmbeddingUpstreamError('嵌入服务返回数据数量不匹配', { retryable: true });
    }

    const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((item) => {
      if (!Array.isArray(item.embedding)) {
        throw new EmbeddingUpstreamError('嵌入服务返回格式错误', { retryable: false });
      }
      return item.embedding;
    });
  }
}

/** Deterministic pseudo-random unit vectors derived from the text hash; for tests and key-less dev. */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly dimensions = 1024) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const digest = createHash('sha256').update(text).digest();
      let state = digest.readUInt32BE(0) || 1;
      const vector = new Array<number>(this.dimensions);
      for (let i = 0; i < this.dimensions; i += 1) {
        state = (state ^ (state << 13)) >>> 0;
        state = (state ^ (state >>> 17)) >>> 0;
        state = (state ^ (state << 5)) >>> 0;
        vector[i] = (state / 0xffffffff) * 2 - 1;
      }
      return normalize(vector);
    });
  }
}

export function createEmbeddingProvider(env: Env): EmbeddingProvider {
  if (env.EMBEDDING_PROVIDER === 'fake') return new FakeEmbeddingProvider(env.EMBEDDING_DIM);
  return new SiliconFlowEmbeddingProvider({
    apiKey: env.SILICONFLOW_API_KEY,
    baseURL: env.SILICONFLOW_BASE_URL,
    model: env.EMBEDDING_MODEL,
    dimensions: env.EMBEDDING_DIM,
  });
}
