export type CodeLanguage = 'typescript' | 'tsx' | 'javascript' | 'jsx' | 'python' | 'text';

export type SkipReason = 'unsupported' | 'excluded' | 'binary' | 'too_large' | 'limit' | 'unsafe_path';

export type SkippedCounts = Record<SkipReason, number>;

const LANGUAGE_BY_EXT: Record<string, CodeLanguage> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  py: 'python',
};

const MIME_BY_LANGUAGE: Record<CodeLanguage, string> = {
  typescript: 'text/x-typescript',
  tsx: 'text/x-typescript',
  javascript: 'text/javascript',
  jsx: 'text/javascript',
  python: 'text/x-python',
  text: 'text/plain',
};

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  'vendor',
  '.next',
  '.turbo',
  '.cache',
]);

const EXCLUDED_FILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
]);

export function emptySkippedCounts(): SkippedCounts {
  return { unsupported: 0, excluded: 0, binary: 0, too_large: 0, limit: 0, unsafe_path: 0 };
}

export function extensionOf(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

export function languageForPath(filePath: string): CodeLanguage | null {
  return LANGUAGE_BY_EXT[extensionOf(filePath)] ?? null;
}

export function mimeForLanguage(language: CodeLanguage): string {
  return MIME_BY_LANGUAGE[language];
}

/** Normalizes a repo-relative path; returns null for absolute paths, traversal or control chars. */
export function normalizeRepoPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
  }
  return segments.join('/');
}

export function isExcludedPath(filePath: string): boolean {
  const segments = filePath.split('/');
  const base = segments[segments.length - 1] ?? '';
  if (EXCLUDED_FILES.has(base)) return true;
  if (/\.min\.(js|mjs|cjs)$/i.test(base)) return true;
  return segments.slice(0, -1).some((segment) => EXCLUDED_DIRS.has(segment));
}

export function isProbablyBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return true;
  }
  return false;
}

export interface CodeFileCaps {
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
}

export interface AcceptedCodeFile {
  path: string;
  content: Buffer;
  language: CodeLanguage;
}

/**
 * Collects supported code files from a repository snapshot while enforcing
 * size/count caps and recording why other entries were skipped.
 */
export class CodeFileCollector {
  readonly files: AcceptedCodeFile[] = [];
  readonly skipped: SkippedCounts = emptySkippedCounts();
  private totalBytes = 0;

  constructor(private readonly caps: CodeFileCaps) {}

  get fileCount(): number {
    return this.files.length;
  }

  skip(reason: SkipReason): void {
    this.skipped[reason] += 1;
  }

  /** Reserves capacity for an entry whose path/type has already been accepted. */
  canAccept(byteLength: number): SkipReason | null {
    if (byteLength > this.caps.maxFileBytes) return 'too_large';
    if (this.files.length >= this.caps.maxFiles) return 'limit';
    if (this.totalBytes + byteLength > this.caps.maxTotalBytes) return 'limit';
    return null;
  }

  /** Returns true when the file was accepted. Caller should pre-check excluded/unsupported. */
  consider(filePath: string, content: Buffer): boolean {
    const reason = this.canAccept(content.length);
    if (reason) {
      this.skip(reason);
      return false;
    }
    const language = languageForPath(filePath);
    if (!language) {
      this.skip('unsupported');
      return false;
    }
    if (isProbablyBinary(content)) {
      this.skip('binary');
      return false;
    }
    const text = content.toString('utf8').replace(/^\uFEFF/, '');
    this.files.push({ path: filePath, content: Buffer.from(text, 'utf8'), language });
    this.totalBytes += content.length;
    return true;
  }
}
