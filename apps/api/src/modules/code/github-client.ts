import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import * as tarStream from 'tar-stream';
import {
  CodeFileCollector,
  isExcludedPath,
  languageForPath,
  normalizeRepoPath,
  type AcceptedCodeFile,
  type SkippedCounts,
} from './file-filter.js';

export type CodeSyncErrorCode =
  | 'not_found'
  | 'unauthorized'
  | 'rate_limited'
  | 'ref_not_found'
  | 'too_large'
  | 'network'
  | 'upstream';

const USER_MESSAGES: Record<CodeSyncErrorCode, string> = {
  not_found: '仓库不存在或无权访问',
  unauthorized: 'GitHub 凭据无效或无权访问该仓库',
  rate_limited: 'GitHub 请求受限，请稍后重试',
  ref_not_found: '分支或提交不存在',
  too_large: '仓库超出大小或文件数量上限',
  network: 'GitHub 服务暂时不可用，请稍后重试',
  upstream: 'GitHub 服务暂时不可用，请稍后重试',
};

export function userMessageForCodeSyncError(error: unknown): string {
  if (error instanceof CodeSyncError) return error.userMessage;
  return USER_MESSAGES.upstream;
}

export class CodeSyncError extends Error {
  readonly userMessage: string;

  constructor(
    readonly code: CodeSyncErrorCode,
    detail?: string,
    options?: { cause?: unknown },
  ) {
    const userMessage = USER_MESSAGES[code];
    super(detail ? `${userMessage} (${detail})` : userMessage, options);
    this.name = 'CodeSyncError';
    this.userMessage = userMessage;
  }
}

export interface TarballSnapshot {
  commitSha: string;
  files: AcceptedCodeFile[];
  skipped: SkippedCounts;
}

export interface GitHubClient {
  resolveCommit(owner: string, repo: string, ref?: string | null): Promise<string>;
  downloadTarball(owner: string, repo: string, sha: string): Promise<Omit<TarballSnapshot, 'commitSha'>>;
}

export interface GitHubClientOptions {
  token?: string;
  apiBaseUrl: string;
  tarballBaseUrl: string;
  maxTarballBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function isRateLimited(res: Response): boolean {
  return res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
}

function mapHttpError(res: Response, context: 'commit' | 'tarball', hasToken: boolean): CodeSyncError {
  const status = res.status;
  if (isRateLimited(res)) return new CodeSyncError('rate_limited', `status ${status}`);
  if (status === 404) return new CodeSyncError('not_found', `status 404`);
  if (status === 422 && context === 'commit') return new CodeSyncError('ref_not_found', 'status 422');
  if (status === 401) return new CodeSyncError('unauthorized', 'status 401');
  if (status === 403) {
    return hasToken
      ? new CodeSyncError('unauthorized', 'status 403')
      : new CodeSyncError('not_found', 'status 403');
  }
  return new CodeSyncError('upstream', `status ${status}`);
}

function authHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': 'rag-project-code-sync',
    'x-github-api-version': '2022-11-28',
    ...extra,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token?.trim() || undefined;
  const apiBase = options.apiBaseUrl.replace(/\/+$/, '');
  const tarballBase = options.tarballBaseUrl.replace(/\/+$/, '');
  const timeoutMs = options.requestTimeoutMs ?? 60_000;

  async function doFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CodeSyncError('network', 'request failed', { cause: error });
    }
  }

  return {
    async resolveCommit(owner, repo, ref) {
      const target = ref ? encodeURIComponent(ref) : 'HEAD';
      const res = await doFetch(`${apiBase}/repos/${owner}/${repo}/commits/${target}`, {
        method: 'GET',
        headers: authHeaders(token, { accept: 'application/vnd.github.sha' }),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw mapHttpError(res, 'commit', Boolean(token));
      }
      const text = (await res.text()).trim();
      if (!SHA_PATTERN.test(text)) {
        throw new CodeSyncError('upstream', 'unexpected commit sha format');
      }
      return text.toLowerCase();
    },

    async downloadTarball(owner, repo, sha) {
      const res = await doFetch(`${tarballBase}/${owner}/${repo}/tar.gz/${sha}`, {
        method: 'GET',
        headers: authHeaders(token, { accept: 'application/gzip, application/octet-stream' }),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw mapHttpError(res, 'tarball', Boolean(token));
      }

      const declared = Number(res.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > options.maxTarballBytes) {
        await res.body.cancel().catch(() => {});
        throw new CodeSyncError('too_large', `tarball content-length ${declared}`);
      }

      const collector = new CodeFileCollector({
        maxFileBytes: options.maxFileBytes,
        maxFiles: options.maxFiles,
        maxTotalBytes: options.maxTotalBytes,
      });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(
            error instanceof CodeSyncError
              ? error
              : new CodeSyncError('upstream', 'tarball stream failed', { cause: error }),
          );
        };
        const succeed = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        let received = 0;
        const source = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length;
            if (received > options.maxTarballBytes) {
              callback(new CodeSyncError('too_large', `tarball exceeds ${options.maxTarballBytes}`));
              return;
            }
            callback(null, chunk);
          },
        });
        const gunzip = createGunzip();
        const extractor = tarStream.extract();

        extractor.on('entry', (header, stream, next) => {
          void handleEntry(header, stream)
            .then(() => next())
            .catch(fail);
        });
        extractor.on('finish', succeed);

        source.on('error', fail);
        counter.on('error', fail);
        gunzip.on('error', fail);
        extractor.on('error', fail);

        source.pipe(counter).pipe(gunzip).pipe(extractor);

        async function handleEntry(
          header: { name: string; type: string; size: number },
          rawStream: unknown,
        ): Promise<void> {
          const stream = rawStream as {
            on(event: string, cb: (arg?: unknown) => void): void;
            resume(): void;
          };
          const drain = () =>
            new Promise<void>((entryDone) => {
              stream.on('end', () => entryDone());
              stream.on('close', () => entryDone());
              stream.on('error', () => entryDone());
              stream.resume();
            });

          const slash = header.name.indexOf('/');
          const rawRelative = slash === -1 ? '' : header.name.slice(slash + 1);
          if (!rawRelative) {
            await drain();
            return;
          }
          if (header.type !== 'file' && header.type !== 'contiguous-file') {
            await drain();
            return;
          }

          const filePath = normalizeRepoPath(rawRelative);
          if (!filePath) {
            collector.skip('unsafe_path');
            await drain();
            return;
          }

          if (isExcludedPath(filePath)) {
            collector.skip('excluded');
            await drain();
            return;
          }
          if (!languageForPath(filePath)) {
            collector.skip('unsupported');
            await drain();
            return;
          }
          const precheck = collector.canAccept(header.size);
          if (precheck) {
            collector.skip(precheck);
            await drain();
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          let overflow = false;
          await new Promise<void>((entryDone, entryFail) => {
            stream.on('data', (rawChunk) => {
              const chunk = rawChunk as Buffer;
              total += chunk.length;
              if (total > options.maxFileBytes || total > header.size + 1) {
                overflow = true;
                chunks.length = 0;
                return;
              }
              chunks.push(chunk);
            });
            stream.on('end', () => entryDone());
            stream.on('error', () => entryFail(new CodeSyncError('upstream', 'tar entry error')));
          });
          if (overflow) {
            collector.skip('too_large');
            return;
          }
          collector.consider(filePath, Buffer.concat(chunks));
        }
      });

      return { files: collector.files, skipped: collector.skipped };
    },
  };
}
