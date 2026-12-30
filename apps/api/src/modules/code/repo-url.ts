const OWNER_OR_NAME = /^[A-Za-z0-9_.-]+$/;
const REF_PATTERN = /^[A-Za-z0-9._/-]+$/;

export interface ParsedRepoUrl {
  owner: string;
  name: string;
  /** Canonical form: https://github.com/{owner}/{name} */
  repoUrl: string;
}

export class InvalidRepoUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRepoUrlError';
  }
}

/** Accepts only https://github.com/{owner}/{repo} (optional .git suffix / trailing slash). */
export function parseRepoUrl(raw: string): ParsedRepoUrl {
  const input = raw.trim();
  if (!input) throw new InvalidRepoUrlError('请填写 GitHub 仓库地址');

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new InvalidRepoUrlError('GitHub 仓库地址格式不正确');
  }

  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    throw new InvalidRepoUrlError('仅支持 https://github.com 的仓库地址');
  }
  if (url.port || url.username || url.password || url.search || url.hash) {
    throw new InvalidRepoUrlError('GitHub 仓库地址格式不正确');
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) {
    throw new InvalidRepoUrlError('请填写仓库根地址，例如 https://github.com/owner/repo');
  }

  const owner = segments[0]!;
  let name = segments[1]!;
  if (name.toLowerCase().endsWith('.git')) name = name.slice(0, -4);

  if (
    !OWNER_OR_NAME.test(owner) ||
    !OWNER_OR_NAME.test(name) ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..'
  ) {
    throw new InvalidRepoUrlError('GitHub 仓库地址格式不正确');
  }

  return { owner, name, repoUrl: `https://github.com/${owner}/${name}` };
}

/** Returns a trimmed ref or null for the repository default branch. */
export function parseRepoRef(raw: string | null | undefined): string | null {
  const input = (raw ?? '').trim();
  if (!input) return null;
  if (input.length > 200) throw new InvalidRepoUrlError('分支或提交名称过长');
  if (input.startsWith('-') || input.includes('..') || !REF_PATTERN.test(input)) {
    throw new InvalidRepoUrlError('分支或提交名称不合法');
  }
  return input;
}
