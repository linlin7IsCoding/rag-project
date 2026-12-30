import { describe, expect, it } from 'vitest';
import {
  EmbeddingUpstreamError,
  FakeEmbeddingProvider,
  SiliconFlowEmbeddingProvider,
} from '../src/modules/ingestion/embedder.js';

function norm(vector: number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('FakeEmbeddingProvider', () => {
  it('produces deterministic unit vectors of the configured dimension', async () => {
    const provider = new FakeEmbeddingProvider(1024);
    const [a1, b1] = await provider.embed(['hello', 'world']);
    const [a2] = await provider.embed(['hello']);

    expect(a1).toHaveLength(1024);
    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b1);
    expect(norm(a1!)).toBeCloseTo(1, 5);
  });
});

describe('SiliconFlowEmbeddingProvider', () => {
  const baseOptions = {
    apiKey: 'test-key',
    baseURL: 'https://embed.example.test/v1/',
    model: 'BAAI/bge-m3',
    dimensions: 4,
    retryBaseDelayMs: 0,
  };

  function vectorFor(text: string): number[] {
    const code = text.charCodeAt(0);
    return [code, code + 1, code + 2, code + 3];
  }

  it('batches requests, preserves order and normalizes vectors', async () => {
    const calls: Array<{ url: string; auth: string | null; body: { model: string; input: string[] } }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      calls.push({
        url: String(url),
        auth: new Headers(init?.headers).get('authorization'),
        body,
      });
      // respond out of order to verify we sort by index
      const data = body.input
        .map((text, index) => ({ index, embedding: vectorFor(text) }))
        .reverse();
      return jsonResponse({ data });
    }) as typeof fetch;

    const provider = new SiliconFlowEmbeddingProvider({
      ...baseOptions,
      batchSize: 2,
      concurrency: 1,
      fetchImpl,
    });

    const vectors = await provider.embed(['a', 'b', 'c', 'd', 'e']);

    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.url === 'https://embed.example.test/v1/embeddings')).toBe(true);
    expect(calls.every((c) => c.auth === 'Bearer test-key')).toBe(true);
    expect(calls.every((c) => c.body.model === 'BAAI/bge-m3')).toBe(true);
    expect(calls.map((c) => c.body.input.length).sort()).toEqual([1, 2, 2]);

    expect(vectors).toHaveLength(5);
    vectors.forEach((vector, index) => {
      const expected = vectorFor(['a', 'b', 'c', 'd', 'e'][index]!);
      const expectedNorm = norm(expected);
      expect(vector).toHaveLength(4);
      expect(norm(vector)).toBeCloseTo(1, 5);
      vector.forEach((value, i) => {
        expect(value).toBeCloseTo(expected[i]! / expectedNorm, 6);
      });
    });
  });

  it('retries retryable upstream errors', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response('busy', { status: 503 });
      return jsonResponse({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
    }) as typeof fetch;

    const provider = new SiliconFlowEmbeddingProvider({ ...baseOptions, fetchImpl });
    const vectors = await provider.embed(['a']);

    expect(calls).toBe(2);
    expect(vectors).toEqual([[1, 0, 0, 0]]);
  });

  it('does not retry non-retryable 4xx errors', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('unauthorized', { status: 401 });
    }) as typeof fetch;

    const provider = new SiliconFlowEmbeddingProvider({ ...baseOptions, fetchImpl });

    await expect(provider.embed(['a'])).rejects.toThrow(EmbeddingUpstreamError);
    await expect(provider.embed(['a'])).rejects.toThrow('嵌入服务返回 401');
    expect(calls).toBe(2); // one call per embed() invocation, no internal retries
  });

  it('fails fast when the api key is missing', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return jsonResponse({ data: [] });
    }) as typeof fetch;

    const provider = new SiliconFlowEmbeddingProvider({ ...baseOptions, apiKey: '', fetchImpl });

    await expect(provider.embed(['a'])).rejects.toThrow('SILICONFLOW_API_KEY 未配置');
    expect(called).toBe(false);
  });

  it('rejects vectors whose dimension does not match the schema', async () => {
    const fetchImpl = (async () =>
      jsonResponse({ data: [{ index: 0, embedding: [1, 0, 0] }] })) as typeof fetch;
    const provider = new SiliconFlowEmbeddingProvider({ ...baseOptions, fetchImpl });

    await expect(provider.embed(['a'])).rejects.toThrow('嵌入维度不匹配');
  });

  it('returns an empty list for empty input without calling the upstream', async () => {
    const fetchImpl = (async () => {
      throw new Error('should not be called');
    }) as typeof fetch;
    const provider = new SiliconFlowEmbeddingProvider({ ...baseOptions, fetchImpl });
    expect(await provider.embed([])).toEqual([]);
  });
});
