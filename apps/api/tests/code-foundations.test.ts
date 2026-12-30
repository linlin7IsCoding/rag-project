import { gzipSync } from 'node:zlib';
import * as tarStream from 'tar-stream';
import { describe, expect, it } from 'vitest';
import { chunkCodeFile } from '../src/modules/code/code-chunker.js';
import {
  queryIdentifiers,
  segmentCodeForTsv,
  segmentQueryForTsv,
} from '../src/modules/code/code-tsv.js';
import {
  CodeFileCollector,
  isExcludedPath,
  languageForPath,
  normalizeRepoPath,
} from '../src/modules/code/file-filter.js';
import {
  CodeSyncError,
  userMessageForCodeSyncError,
  createGitHubClient,
  type GitHubClientOptions,
} from '../src/modules/code/github-client.js';
import { candidateImportPaths, resolveImportDocumentId } from '../src/modules/code/import-resolver.js';
import { InvalidRepoUrlError, parseRepoRef, parseRepoUrl } from '../src/modules/code/repo-url.js';

const CHUNK_OPTIONS = { targetTokens: 500, maxTokens: 800, overlapTokens: 80 };

async function makeTarGz(
  entries: Array<{ name: string; content: string | Buffer; type?: 'file' | 'symlink' }>,
): Promise<Buffer> {
  const pack = tarStream.pack();
  const chunks: Buffer[] = [];
  pack.on('data', (chunk: unknown) => chunks.push(chunk as Buffer));
  const done = new Promise<void>((resolve) => pack.on('end', resolve));
  for (const entry of entries) {
    const content = typeof entry.content === 'string' ? Buffer.from(entry.content) : entry.content;
    if (entry.type === 'symlink') {
      pack.entry({ name: entry.name, type: 'symlink', linkname: 'target.ts' });
    } else {
      pack.entry({ name: entry.name, type: 'file', size: content.length }, content);
    }
  }
  pack.finalize();
  await done;
  return gzipSync(Buffer.concat(chunks));
}

function clientOptions(overrides: Partial<GitHubClientOptions> = {}): GitHubClientOptions {
  return {
    apiBaseUrl: 'https://api.github.test',
    tarballBaseUrl: 'https://tarball.github.test',
    maxTarballBytes: 10 * 1024 * 1024,
    maxFileBytes: 200 * 1024,
    maxFiles: 1000,
    maxTotalBytes: 20 * 1024 * 1024,
    ...overrides,
  };
}

describe('repo-url', () => {
  it('accepts and normalizes GitHub repo URLs', () => {
    expect(parseRepoUrl('https://github.com/acme/demo')).toMatchObject({
      owner: 'acme',
      name: 'demo',
      repoUrl: 'https://github.com/acme/demo',
    });
    expect(parseRepoUrl('https://github.com/acme/demo.git/').repoUrl).toBe(
      'https://github.com/acme/demo',
    );
  });

  it('rejects non-GitHub or malformed URLs', () => {
    for (const url of [
      '',
      'http://github.com/acme/demo',
      'https://gitlab.com/acme/demo',
      'https://github.com/acme',
      'https://github.com/acme/demo/tree/main',
      'https://github.com/acme/demo?x=1',
      'https://user:pass@github.com/acme/demo',
      'https://github.com.evil.com/acme/demo',
    ]) {
      expect(() => parseRepoUrl(url), url).toThrow(InvalidRepoUrlError);
    }
  });

  it('validates refs', () => {
    expect(parseRepoRef('')).toBeNull();
    expect(parseRepoRef('feature/code-kb')).toBe('feature/code-kb');
    expect(() => parseRepoRef('../main')).toThrow(InvalidRepoUrlError);
    expect(() => parseRepoRef('-ref')).toThrow(InvalidRepoUrlError);
    expect(() => parseRepoRef('a b')).toThrow(InvalidRepoUrlError);
  });
});

describe('file-filter', () => {
  it('maps supported extensions to languages', () => {
    expect(languageForPath('src/a.ts')).toBe('typescript');
    expect(languageForPath('src/a.tsx')).toBe('tsx');
    expect(languageForPath('src/a.mjs')).toBe('javascript');
    expect(languageForPath('src/a.jsx')).toBe('jsx');
    expect(languageForPath('pkg/a.py')).toBe('python');
    expect(languageForPath('README.md')).toBeNull();
  });

  it('excludes dependency/build directories and lockfiles', () => {
    expect(isExcludedPath('node_modules/pkg/index.js')).toBe(true);
    expect(isExcludedPath('apps/api/dist/server.js')).toBe(true);
    expect(isExcludedPath('pnpm-lock.yaml')).toBe(true);
    expect(isExcludedPath('src/app.min.js')).toBe(true);
    expect(isExcludedPath('src/server.ts')).toBe(false);
  });

  it('normalizes safe repo paths only', () => {
    expect(normalizeRepoPath('./src/a.ts')).toBe('src/a.ts');
    expect(normalizeRepoPath('src\\a.ts')).toBe('src/a.ts');
    expect(normalizeRepoPath('../evil.ts')).toBeNull();
    expect(normalizeRepoPath('/etc/passwd')).toBeNull();
    expect(normalizeRepoPath('a/../../b.ts')).toBeNull();
  });

  it('enforces caps and binary detection', () => {
    const collector = new CodeFileCollector({ maxFileBytes: 100, maxFiles: 2, maxTotalBytes: 150 });
    expect(collector.consider('a.ts', Buffer.from('export const a = 1;'))).toBe(true);
    expect(collector.consider('b.ts', Buffer.alloc(101, 97))).toBe(false);
    expect(collector.skipped.too_large).toBe(1);
    expect(collector.consider('c.ts', Buffer.from([0, 1, 2, 3]))).toBe(false);
    expect(collector.skipped.binary).toBe(1);
    expect(collector.consider('d.ts', Buffer.from('x'.repeat(100)))).toBe(true);
    expect(collector.consider('e.ts', Buffer.from('const e = 1;'))).toBe(false);
    expect(collector.skipped.limit).toBe(1);
    expect(collector.files.map((f) => f.path)).toEqual(['a.ts', 'd.ts']);
  });
});

describe('code-tsv', () => {
  it('splits identifiers while keeping the original token', () => {
    const text = 'export const createChatStream = getUserById(HTTPResponse, v2Client);';
    const tokens = segmentCodeForTsv(text);
    expect(tokens).toContain('createchatstream');
    expect(tokens).toContain('create');
    expect(tokens).toContain('chat');
    expect(tokens).toContain('stream');
    expect(tokens).toContain('getuserbyid');
    expect(tokens).toContain('http');
    expect(tokens).toContain('response');
    expect(tokens).toContain('v2');
    expect(segmentQueryForTsv('createChatStream 在哪定义')).toContain('createchatstream');
  });

  it('extracts raw lowercased identifiers for exact symbol matching', () => {
    expect(queryIdentifiers('HTTPError 与 createInstance 的 HTTPError')).toEqual([
      'httperror',
      'createinstance',
    ]);
    expect(queryIdentifiers('在哪里定义')).toEqual([]);
  });
});

describe('code-chunker', () => {
  it('chunks TypeScript by declaration with symbol metadata', async () => {
    const code = `import { foo } from './util.js';
import type { Bar } from './types.js';

export function greet(name: string): string {
  return 'hi ' + name;
}

export class Service {
  private count = 0;
  run(x: number): number {
    return x + this.count;
  }
  arrow = async () => {
    return 1;
  };
}

const CONST = 42;
`;
    const result = await chunkCodeFile({ language: 'typescript', content: code, options: CHUNK_OPTIONS });
    const bySymbol = new Map(result.symbols.map((s) => [s.qualifiedName, s]));
    expect(bySymbol.get('greet')).toMatchObject({ kind: 'function', startLine: 4, endLine: 6 });
    expect(bySymbol.get('Service')).toMatchObject({ kind: 'class', startLine: 8, endLine: 16 });
    expect(bySymbol.get('Service.run')).toMatchObject({ kind: 'method', startLine: 10, endLine: 12 });
    expect(bySymbol.get('Service.arrow')).toMatchObject({ kind: 'method', startLine: 13, endLine: 15 });

    const methodChunk = result.chunks.find((c) => c.symbolName === 'run');
    expect(methodChunk).toMatchObject({
      symbolKind: 'method',
      headingPath: 'Service > run',
      startLine: 10,
      endLine: 12,
    });
    expect(methodChunk?.content).toContain('return x + this.count;');

    expect(result.imports).toEqual([
      { specifier: './util.js', importedNames: ['foo'], isTypeOnly: false, line: 1 },
      { specifier: './types.js', importedNames: ['Bar'], isTypeOnly: true, line: 2 },
    ]);
    // Module-level leftovers (imports/constants) are chunked with kind=module.
    expect(result.chunks.some((c) => c.symbolKind === 'module')).toBe(true);
  });

  it('chunks Python classes and methods', async () => {
    const code = `import os
from .util import helper, other as o

def top(a):
    return a

class Foo:
    def bar(self):
        return 1
`;
    const result = await chunkCodeFile({ language: 'python', content: code, options: CHUNK_OPTIONS });
    expect(result.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      'function:top',
      'class:Foo',
      'method:Foo.bar',
    ]);
    expect(result.imports).toMatchObject([
      { specifier: 'os', importedNames: null },
      { specifier: '.util', importedNames: ['helper', 'other'] },
    ]);
    expect(result.chunks.find((c) => c.symbolName === 'bar')?.headingPath).toBe('Foo > bar');
  });

  it('splits oversized declarations and keeps line ranges', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `  const v${i} = computeValue(${i});`);
    const code = `export function big() {\n${lines.join('\n')}\n}\n`;
    const result = await chunkCodeFile({
      language: 'typescript',
      content: code,
      options: { targetTokens: 60, maxTokens: 80, overlapTokens: 10 },
    });
    const chunks = result.chunks.filter((c) => c.symbolName === 'big');
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks[chunks.length - 1]?.endLine).toBe(42);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBeLessThanOrEqual(80);
    }
    expect(result.symbols[0]).toMatchObject({ name: 'big', startLine: 1, endLine: 42, chunkIndex: 0 });
  });

  it('falls back to line windows for unsupported languages', async () => {
    const code = 'line1\nline2\nline3\nline4';
    const result = await chunkCodeFile({
      language: 'text',
      content: code,
      options: { targetTokens: 3, maxTokens: 4, overlapTokens: 0 },
    });
    expect(result.symbols).toEqual([]);
    expect(result.chunks.length).toBeGreaterThan(1);
    expect(result.chunks[0]).toMatchObject({ symbolKind: 'module', startLine: 1 });
  });
});

describe('import-resolver', () => {
  const known = new Map([
    ['src/util.ts', 'doc-util'],
    ['src/types.ts', 'doc-types'],
    ['pkg/__init__.py', 'doc-init'],
    ['pkg/util.py', 'doc-pkg-util'],
  ]);

  it('resolves TS relative imports (including .js → .ts rewrite)', () => {
    expect(candidateImportPaths('src/a.ts', 'typescript', './util.js')).toContain('src/util.ts');
    expect(resolveImportDocumentId('src/a.ts', 'typescript', './util.js', known)).toBe('doc-util');
    expect(resolveImportDocumentId('src/a.ts', 'typescript', 'langchain', known)).toBeNull();
  });

  it('resolves Python relative and absolute imports', () => {
    expect(resolveImportDocumentId('pkg/a.py', 'python', '.util', known)).toBe('doc-pkg-util');
    expect(resolveImportDocumentId('pkg/a.py', 'python', 'pkg.util', known)).toBe('doc-pkg-util');
    expect(resolveImportDocumentId('pkg/a.py', 'python', '.', known)).toBe('doc-init');
  });
});

describe('github-client', () => {
  it('resolves commit sha with token header and downloads filtered tarball', async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const tarGz = await makeTarGz([
      { name: 'acme-demo-abc/src/index.ts', content: 'export const a = 1;\n' },
      { name: 'acme-demo-abc/pkg/app.py', content: 'def run():\n    return 1\n' },
      { name: 'acme-demo-abc/node_modules/x/index.js', content: 'x' },
      { name: 'acme-demo-abc/README.md', content: '# hi' },
      { name: 'acme-demo-abc/src/link.ts', content: '', type: 'symlink' },
      { name: 'acme-demo-abc/src/../evil.ts', content: 'export const evil = 1;' },
      { name: 'acme-demo-abc/src/bin.ts', content: Buffer.from([0, 1, 2, 3]) },
    ]);
    const sha = 'a'.repeat(40);
    const client = createGitHubClient(
      clientOptions({
        token: 'secret-token',
        maxTarballBytes: tarGz.length,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const urlStr = String(url);
          requests.push({ url: urlStr, headers: new Headers(init?.headers) });
          if (urlStr.endsWith('/commits/HEAD')) {
            return new Response(sha, { status: 200, headers: { 'content-type': 'text/plain' } });
          }
          if (urlStr.endsWith(`/tar.gz/${sha}`)) {
            return new Response(new Uint8Array(tarGz), {
              status: 200,
              headers: { 'content-length': String(tarGz.length) },
            });
          }
          return new Response('not found', { status: 404 });
        }) as typeof fetch,
      }),
    );

    expect(await client.resolveCommit('acme', 'demo', null)).toBe(sha);
    const snapshot = await client.downloadTarball('acme', 'demo', sha);
    expect(snapshot.files.map((f) => f.path).sort()).toEqual(['pkg/app.py', 'src/index.ts']);
    expect(snapshot.skipped).toMatchObject({
      excluded: 1,
      unsupported: 1,
      unsafe_path: 1,
      binary: 1,
    });
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer secret-token');
    expect(requests[1]?.headers.get('authorization')).toBe('Bearer secret-token');
  });

  it('maps HTTP failures to safe user messages', async () => {
    const makeClient = (status: number, headers: Record<string, string> = {}) =>
      createGitHubClient(
        clientOptions({
          fetchImpl: (async () => new Response('upstream detail sk-secret', { status, headers })) as typeof fetch,
        }),
      );

    await expect(makeClient(404).resolveCommit('a', 'b', null)).rejects.toMatchObject({
      code: 'not_found',
      userMessage: '仓库不存在或无权访问',
    });
    await expect(makeClient(422).resolveCommit('a', 'b', 'nope')).rejects.toMatchObject({
      code: 'ref_not_found',
      userMessage: '分支或提交不存在',
    });
    await expect(
      makeClient(403, { 'x-ratelimit-remaining': '0' }).resolveCommit('a', 'b', null),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(makeClient(500).resolveCommit('a', 'b', null)).rejects.toMatchObject({
      code: 'upstream',
    });

    const networkClient = createGitHubClient(
      clientOptions({
        fetchImpl: (async () => {
          throw new Error('connect ECONNREFUSED');
        }) as typeof fetch,
      }),
    );
    await expect(networkClient.resolveCommit('a', 'b', null)).rejects.toBeInstanceOf(CodeSyncError);
    await expect(networkClient.resolveCommit('a', 'b', null)).rejects.toMatchObject({
      userMessage: 'GitHub 服务暂时不可用，请稍后重试',
    });
  });

  it('never leaks the GitHub token into error messages', async () => {
    const token = 'ghp_superSecretToken123';
    const client = createGitHubClient(
      clientOptions({
        token,
        fetchImpl: (async () =>
          new Response(`upstream echo ${token}`, { status: 401 })) as typeof fetch,
      }),
    );
    let caught: unknown;
    try {
      await client.resolveCommit('acme', 'demo', null);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodeSyncError);
    const syncError = caught as CodeSyncError;
    expect(syncError.code).toBe('unauthorized');
    expect(syncError.message).not.toContain(token);
    expect(syncError.userMessage).not.toContain(token);
    expect(userMessageForCodeSyncError(syncError)).toBe('GitHub 凭据无效或无权访问该仓库');
  });

  it('rejects tarballs over the size limit', async () => {
    const tarGz = await makeTarGz([{ name: 'a-b-c/x.ts', content: 'export const x = 1;' }]);
    const client = createGitHubClient(
      clientOptions({
        maxTarballBytes: tarGz.length - 1,
        fetchImpl: (async () =>
          new Response(new Uint8Array(tarGz), {
            status: 200,
            headers: { 'content-length': String(tarGz.length) },
          })) as typeof fetch,
      }),
    );
    await expect(client.downloadTarball('a', 'b', 'c'.repeat(40))).rejects.toMatchObject({
      code: 'too_large',
      userMessage: '仓库超出大小或文件数量上限',
    });
  });
});
