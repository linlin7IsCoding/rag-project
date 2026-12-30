import path from 'node:path';
import type { CodeLanguage } from './file-filter.js';

const TS_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'];
const TS_IMPORT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'];

function isTsLike(language: CodeLanguage): boolean {
  return language === 'typescript' || language === 'tsx' || language === 'javascript' || language === 'jsx';
}

function posixNormalize(input: string): string {
  return path.posix.normalize(input).replace(/^\.\//, '');
}

/** Candidate repo-relative paths an import specifier may resolve to (in priority order). */
export function candidateImportPaths(
  fromPath: string,
  language: CodeLanguage,
  specifier: string,
): string[] {
  const candidates: string[] = [];
  if (isTsLike(language)) {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return candidates;
    let base = posixNormalize(path.posix.join(path.posix.dirname(fromPath), specifier));
    const tsRewrite = /\.(m|c)?jsx?$/.exec(base);
    if (tsRewrite) {
      const stem = base.slice(0, -tsRewrite[0].length);
      for (const ext of TS_IMPORT_EXTENSIONS) candidates.push(`${stem}${ext}`);
    }
    if (base.endsWith('.d.ts')) {
      candidates.push(base);
      base = base.slice(0, -'.d.ts'.length);
    }
    for (const ext of TS_EXTENSIONS) candidates.push(`${base}${ext}`);
    for (const ext of TS_EXTENSIONS.slice(1)) candidates.push(`${base}/index${ext}`);
    return [...new Set(candidates)];
  }

  if (language === 'python') {
    const relative = /^(\.+)(.*)$/.exec(specifier);
    let baseDir: string;
    let modulePath: string;
    if (relative) {
      const dots = relative[1]!.length;
      const dirname = path.posix.dirname(fromPath);
      baseDir = dirname === '.' ? '' : dirname;
      for (let i = 0; i < dots - 1; i += 1) baseDir = path.posix.dirname(baseDir === '.' ? '' : baseDir);
      if (baseDir === '.') baseDir = '';
      modulePath = relative[2]!.replace(/\./g, '/').replace(/^\//, '');
    } else {
      baseDir = '';
      modulePath = specifier.replace(/\./g, '/');
    }
    const joined = posixNormalize(
      modulePath ? (baseDir ? `${baseDir}/${modulePath}` : modulePath) : baseDir || '.',
    );
    candidates.push(`${joined}.py`, `${joined}/__init__.py`);
    return [...new Set(candidates)];
  }

  return candidates;
}

/** Resolves a specifier to a known document id using a repo-path → documentId map. */
export function resolveImportDocumentId(
  fromPath: string,
  language: CodeLanguage,
  specifier: string,
  pathToDocumentId: Map<string, string>,
): string | null {
  for (const candidate of candidateImportPaths(fromPath, language, specifier)) {
    const id = pathToDocumentId.get(candidate);
    if (id) return id;
  }
  return null;
}
