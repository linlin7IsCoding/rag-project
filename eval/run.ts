import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface ExpectedSource {
  document: string;
  page?: number | null;
  headingPath?: string | null;
}

type GoldenMode = 'document' | 'code';

interface GoldenItem {
  id: string;
  kb: string;
  question: string;
  answerable: boolean;
  answer_keywords: string[];
  expected_sources: ExpectedSource[];
  expected_files: string[];
  expected_symbols: string[];
  cross_file: boolean;
}

interface GoldenFile {
  mode: GoldenMode;
  items: GoldenItem[];
}

interface DocumentListItem {
  filename: string;
  lineCount: number | null;
}

interface RetrievalResult {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  startLine: number | null;
  endLine: number | null;
  content: string;
  denseRank: number | null;
  sparseRank: number | null;
  rrfScore: number;
}

interface Citation {
  rank: number;
  documentName: string;
  page: number | null;
  headingPath: string | null;
  startLine: number | null;
  endLine: number | null;
  snippet: string;
  score: number;
}

interface ChatOutcome {
  text: string;
  citations: Citation[];
  errorText: string | null;
}

interface ChatResult {
  conversationId: string | null;
  outcome: ChatOutcome;
}

interface ItemResult {
  item: GoldenItem;
  matchedRank: number | null;
  topSources: string[];
  citationMatched?: boolean;
  refused?: boolean;
  crossFilePassed?: boolean;
  answer?: string;
  citationCount?: number;
  errorText?: string | null;
}

interface Metrics {
  hitRate: number;
  mrr: number;
  citationAccuracy: number | null;
  refusalRate: number | null;
  crossFilePassRate?: number | null;
  crossFilePassed?: number;
  crossFileTotal?: number;
}

interface BaselineFile {
  generatedAt: string;
  topK: number;
  counts: { answerable: number; unanswerable: number };
  metrics: Metrics;
}

interface CliOptions {
  help: boolean;
  baseUrl: string;
  email: string;
  password: string;
  topK: number;
  goldenPath: string;
  baselinePath: string;
  updateBaseline: boolean;
  chat: boolean;
  limit: number | null;
  only: string[] | null;
}

const SC_HIT_RATE_MIN = 0.9;
const SC_CITATION_ACCURACY_MIN = 0.9;
const SC_REFUSAL_RATE_MIN = 0.8;
const MIN_ANSWERABLE = 30;
const MIN_UNANSWERABLE = 5;

const CODE_HIT_RATE_MIN = 0.85;
const CODE_CITATION_ACCURACY_MIN = 0.85;
const CODE_REFUSAL_RATE_MIN = 0.8;
const CODE_MIN_TOTAL = 15;
const CODE_MIN_UNANSWERABLE = 2;
const CODE_MIN_CROSS_FILE = 3;
const CODE_MIN_CROSS_PASS = 2;

const NOT_FOUND_PATTERN =
  /未(?:在(?:所选)?知识库中)?找到|没有找到|未能找到|无法回答|无法确定|未提及|没有提及|无法从|资料不足|不包含相关|没有相关/;

function usage(): string {
  return `用法：pnpm eval -- [选项]

选项：
  --base-url <url>       API 地址（默认 http://localhost:3000，或 EVAL_BASE_URL）
  --email <email>        登录邮箱（默认 ADMIN_EMAIL）
  --password <pwd>       登录密码（默认 ADMIN_PASSWORD）
  --top-k <n>            检索 hit rate@K 与调试接口使用的 topK，1-10（默认 RETRIEVAL_TOP_K 或 6）
  --golden <path>        黄金集路径（默认 eval/golden.jsonl）
  --baseline <path>      基线路径（默认 eval/baseline.json）
  --update-baseline      用本次结果覆盖写入基线文件
  --no-chat              只跑检索指标（hit rate@K / MRR），跳过问答与引用/拒答评估
  --limit <n>            抽样运行前 n 题（不做阈值判定，也不写基线）
  --only <id,id,...>     只运行指定 id 的题目（抽样模式，不做阈值判定）
  --help                 显示帮助

评测流程：
  1. 用管理员账号登录，按黄金集里的 kb 名称找到对应知识库；
  2. 对每题调用 POST /api/retrieval/search 计算 hit rate@K 与 MRR；
  3. 对每题调用 POST /api/chat 流式问答（结束后删除临时会话），计算引用准确率与无答案拒答率；
  4. 输出报告并与基线文件对比；SC-003/SC-004（代码黄金集为 SC-C03）不达标时以非零码退出。

代码知识库评测（黄金集字段为 expected_files / cross_file）：
  pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline
  - 文件命中率@K：检索 topK 结果包含预期文件；MRR：首个预期文件排名；
  - 引用准确率：回答实际引用包含预期文件且行号落在文件真实行数内；
  - 跨文件题通过：预期文件被检索或引用命中，且回答包含全部 answer_keywords。`;
}

async function loadDotEnv(): Promise<void> {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  const content = await readFile(envPath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function parseArgs(argv: string[]): CliOptions {
  const envTopK = Number(process.env.RETRIEVAL_TOP_K ?? '6');
  const defaultTopK = Number.isInteger(envTopK) && envTopK >= 1 && envTopK <= 10 ? envTopK : 6;
  const options: CliOptions = {
    help: false,
    baseUrl: process.env.EVAL_BASE_URL ?? 'http://localhost:3000',
    email: process.env.ADMIN_EMAIL ?? '',
    password: process.env.ADMIN_PASSWORD ?? '',
    topK: defaultTopK,
    goldenPath: path.resolve(process.cwd(), 'eval/golden.jsonl'),
    baselinePath: path.resolve(process.cwd(), 'eval/baseline.json'),
    updateBaseline: false,
    chat: true,
    limit: null,
    only: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    const [flag, inline] = raw.split('=', 2);
    const readValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`选项 ${raw} 缺少取值`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case '--':
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--base-url':
        options.baseUrl = readValue().replace(/\/+$/, '');
        break;
      case '--email':
        options.email = readValue();
        break;
      case '--password':
        options.password = readValue();
        break;
      case '--top-k': {
        const value = Number(readValue());
        if (!Number.isInteger(value) || value < 1 || value > 10) {
          throw new Error('--top-k 必须是 1 到 10 之间的整数');
        }
        options.topK = value;
        break;
      }
      case '--golden':
        options.goldenPath = path.resolve(process.cwd(), readValue());
        break;
      case '--baseline':
        options.baselinePath = path.resolve(process.cwd(), readValue());
        break;
      case '--update-baseline':
        options.updateBaseline = true;
        break;
      case '--no-chat':
        options.chat = false;
        break;
      case '--limit': {
        const value = Number(readValue());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error('--limit 必须是正整数');
        }
        options.limit = value;
        break;
      }
      case '--only': {
        const ids = readValue()
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id.length > 0);
        if (ids.length === 0) throw new Error('--only 需要至少一个题目 id');
        options.only = ids;
        break;
      }
      default:
        throw new Error(`未知选项：${raw}（使用 --help 查看用法）`);
    }
  }
  return options;
}

async function loadGolden(filePath: string): Promise<GoldenFile> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch {
    throw new Error(`无法读取黄金集：${filePath}`);
  }
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let documentCount = 0;
  let codeCount = 0;
  const seenIds = new Set<string>();
  const items = lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `黄金集第 ${index + 1} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const item = parsed as Partial<GoldenItem> & Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id) {
      throw new Error(`黄金集第 ${index + 1} 行缺少 id`);
    }
    if (seenIds.has(item.id)) {
      throw new Error(`黄金集存在重复 id：${item.id}`);
    }
    seenIds.add(item.id);
    if (typeof item.kb !== 'string' || !item.kb) {
      throw new Error(`题目 ${item.id} 缺少 kb 名称`);
    }
    if (typeof item.question !== 'string' || !item.question.trim()) {
      throw new Error(`题目 ${item.id} 缺少 question`);
    }
    if (typeof item.answerable !== 'boolean') {
      throw new Error(`题目 ${item.id} 缺少 answerable 布尔字段`);
    }
    if (item.cross_file !== undefined && typeof item.cross_file !== 'boolean') {
      throw new Error(`题目 ${item.id} 的 cross_file 必须是布尔值`);
    }

    const isCodeItem = 'expected_files' in item;
    if (isCodeItem) {
      codeCount += 1;
      const expectedFiles = item.expected_files;
      if (
        !Array.isArray(expectedFiles) ||
        expectedFiles.some((file) => typeof file !== 'string' || !file)
      ) {
        throw new Error(`题目 ${item.id} 的 expected_files 必须是非空字符串数组`);
      }
      if (item.answerable && expectedFiles.length === 0) {
        throw new Error(`有答案题目 ${item.id} 缺少 expected_files`);
      }
      if (
        item.expected_symbols !== undefined &&
        (!Array.isArray(item.expected_symbols) ||
          item.expected_symbols.some((symbol) => typeof symbol !== 'string'))
      ) {
        throw new Error(`题目 ${item.id} 的 expected_symbols 必须是字符串数组`);
      }
      return {
        id: item.id,
        kb: item.kb,
        question: item.question,
        answerable: item.answerable,
        answer_keywords: Array.isArray(item.answer_keywords) ? item.answer_keywords : [],
        expected_sources: [],
        expected_files: expectedFiles as string[],
        expected_symbols: Array.isArray(item.expected_symbols)
          ? (item.expected_symbols as string[])
          : [],
        cross_file: item.cross_file === true,
      };
    }

    documentCount += 1;
    const expectedSources = Array.isArray(item.expected_sources) ? item.expected_sources : [];
    if (item.answerable && expectedSources.length === 0) {
      throw new Error(`有答案题目 ${item.id} 缺少 expected_sources`);
    }
    for (const source of expectedSources) {
      if (!source || typeof source.document !== 'string' || !source.document) {
        throw new Error(`题目 ${item.id} 的 expected_sources 缺少 document`);
      }
    }
    return {
      id: item.id,
      kb: item.kb,
      question: item.question,
      answerable: item.answerable,
      answer_keywords: Array.isArray(item.answer_keywords) ? item.answer_keywords : [],
      expected_sources: expectedSources,
      expected_files: [],
      expected_symbols: [],
      cross_file: false,
    };
  });

  if (documentCount > 0 && codeCount > 0) {
    throw new Error('同一黄金集不能混用文档题（expected_sources）与代码题（expected_files）');
  }
  return { mode: codeCount > 0 ? 'code' : 'document', items };
}

function matchesSource(
  candidate: { documentName: string; page: number | null; headingPath: string | null },
  expected: ExpectedSource,
): boolean {
  if (candidate.documentName !== expected.document) return false;
  if (expected.page !== undefined && expected.page !== null && candidate.page !== expected.page) {
    return false;
  }
  if (
    expected.headingPath !== undefined &&
    expected.headingPath !== null &&
    !(candidate.headingPath ?? '').includes(expected.headingPath)
  ) {
    return false;
  }
  return true;
}

function matchesAnySource(
  candidate: { documentName: string; page: number | null; headingPath: string | null },
  expectedSources: ExpectedSource[],
): boolean {
  return expectedSources.some((expected) => matchesSource(candidate, expected));
}

function isCitationLineValid(
  citation: Pick<Citation, 'startLine' | 'endLine'>,
  lineCount: number | null | undefined,
): boolean {
  if (typeof citation.startLine !== 'number' || citation.startLine < 1) return false;
  if (typeof citation.endLine !== 'number' || citation.endLine < citation.startLine) return false;
  if (typeof lineCount === 'number' && citation.endLine > lineCount) return false;
  return true;
}

function missingKeywords(answer: string, keywords: string[]): string[] {
  const normalized = answer.toLowerCase();
  return keywords.filter((keyword) => !normalized.includes(keyword.toLowerCase()));
}

function looksLikeExplicitNotFound(text: string): boolean {
  return NOT_FOUND_PATTERN.test(text.replace(/\s+/g, ' '));
}

function formatSource(candidate: {
  documentName: string;
  page: number | null;
  headingPath: string | null;
  startLine?: number | null;
  endLine?: number | null;
}): string {
  const parts = [candidate.documentName];
  if (candidate.page !== null) parts.push(`p${candidate.page}`);
  if (typeof candidate.startLine === 'number') {
    parts.push(
      typeof candidate.endLine === 'number' && candidate.endLine !== candidate.startLine
        ? `L${candidate.startLine}-${candidate.endLine}`
        : `L${candidate.startLine}`,
    );
  }
  if (candidate.headingPath) parts.push(candidate.headingPath);
  return parts.join('#');
}

async function requestJson<T>(url: string, init: RequestInit, timeoutMs = 30_000): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    let detail = '';
    try {
      const data = (await res.json()) as { error?: { message?: string } };
      if (data.error?.message) detail = `：${data.error.message}`;
    } catch {
      // non-JSON error body
    }
    throw new Error(`请求失败 HTTP ${res.status}${detail}（${init.method ?? 'GET'} ${url}）`);
  }
  return (await res.json()) as T;
}

async function apiLogin(baseUrl: string, email: string, password: string): Promise<string> {
  const data = await requestJson<{ accessToken?: string; error?: { message?: string } }>(
    `${baseUrl}/api/auth/login`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    },
  );
  if (!data.accessToken) throw new Error('登录响应缺少 accessToken');
  return data.accessToken;
}

async function listKnowledgeBases(
  baseUrl: string,
  token: string,
): Promise<Array<{ id: string; name: string }>> {
  return requestJson(
    `${baseUrl}/api/knowledge-bases`,
    { headers: { authorization: `Bearer ${token}` } },
  );
}

async function listDocuments(
  baseUrl: string,
  token: string,
  kbId: string,
): Promise<DocumentListItem[]> {
  return requestJson(`${baseUrl}/api/knowledge-bases/${kbId}/documents`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

async function searchQuestion(
  baseUrl: string,
  token: string,
  query: string,
  kbIds: string[],
  topK: number,
): Promise<RetrievalResult[]> {
  const data = await requestJson<{ results: RetrievalResult[] }>(`${baseUrl}/api/retrieval/search`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, kbIds, topK }),
  });
  return data.results;
}

async function askChat(
  baseUrl: string,
  token: string,
  kbIds: string[],
  question: string,
): Promise<ChatResult> {
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      kbIds,
      messages: [
        { id: `eval-${randomUUID()}`, role: 'user', parts: [{ type: 'text', text: question }] },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const conversationId = res.headers.get('x-conversation-id');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`聊天接口失败 HTTP ${res.status}：${body.slice(0, 200)}`);
  }
  const outcome: ChatOutcome = { text: '', citations: [], errorText: null };
  const reader = res.body?.getReader();
  if (!reader) return { conversationId, outcome };

  const decoder = new TextDecoder();
  let buffer = '';
  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') {
      outcome.text += chunk.delta;
    } else if (chunk.type === 'data-citations') {
      const data = chunk.data as { citations?: Citation[] } | undefined;
      if (Array.isArray(data?.citations)) outcome.citations = data.citations;
    } else if (chunk.type === 'error' && typeof chunk.errorText === 'string') {
      outcome.errorText = chunk.errorText;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      handleLine(buffer.slice(0, newlineIndex));
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
    }
  }
  if (buffer) handleLine(buffer);
  return { conversationId, outcome };
}

async function deleteConversation(
  baseUrl: string,
  token: string,
  conversationId: string,
): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/conversations/${conversationId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function percent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function formatDelta(current: number | null, baseline: number | null | undefined): string {
  if (current === null || baseline === null || baseline === undefined) return '—';
  const delta = (current - baseline) * 100;
  const sign = delta > 0 ? '+' : '';
  return `${sign}${delta.toFixed(1)}pp`;
}

function formatDeltaValue(current: number, baseline: number | undefined): string {
  if (baseline === undefined) return '—';
  const delta = current - baseline;
  const sign = delta > 0 ? '+' : '';
  return `${sign}${delta.toFixed(3)}`;
}

function printReport(input: {
  options: CliOptions;
  mode: GoldenMode;
  items: GoldenItem[];
  results: ItemResult[];
  metrics: Metrics;
  counts: { answerable: number; unanswerable: number };
  baseline: BaselineFile | null;
  baselineLoaded: boolean;
  writtenBaseline: boolean;
  limited: boolean;
}): number {
  const {
    options,
    mode,
    results,
    metrics,
    counts,
    baseline,
    baselineLoaded,
    writtenBaseline,
    limited,
  } = input;
  const isCode = mode === 'code';
  const hitMin = isCode ? CODE_HIT_RATE_MIN : SC_HIT_RATE_MIN;
  const citationMin = isCode ? CODE_CITATION_ACCURACY_MIN : SC_CITATION_ACCURACY_MIN;
  const refusalMin = isCode ? CODE_REFUSAL_RATE_MIN : SC_REFUSAL_RATE_MIN;
  const scTag = isCode ? 'SC-C03' : 'SC-003';
  const crossTotal = results.filter((result) => result.item.answerable && result.item.cross_file).length;
  const hitLabel = isCode ? '文件命中率' : '检索 hit rate';
  const lines: string[] = [];
  lines.push('');
  lines.push('================ 黄金集评测报告 ================');
  lines.push(
    `样本：共 ${input.items.length} 题（有答案 ${counts.answerable}，无答案 ${counts.unanswerable}${isCode ? `，跨文件 ${crossTotal}` : ''}）  topK=${options.topK}  模式=${options.chat ? '检索+问答' : '仅检索（--no-chat）'}${limited ? '  抽样模式' : ''}`,
  );
  if (options.chat) {
    lines.push(
      '说明：问答引用的检索 topK 取服务端配置（RETRIEVAL_TOP_K），请保持与 --top-k 一致以便对照。',
    );
  }
  lines.push('');
  if (counts.answerable === 0) {
    lines.push(`${hitLabel}@${options.topK}: —（本次样本不含可回答题目）`);
    lines.push('检索 MRR: —');
  } else {
    lines.push(
      `${hitLabel}@${options.topK}: ${percent(metrics.hitRate)}（${Math.round(metrics.hitRate * counts.answerable)}/${counts.answerable}）  [${scTag} 目标 ≥ ${Math.round(hitMin * 100)}%] ${metrics.hitRate >= hitMin ? 'PASS' : 'FAIL'}`,
    );
    lines.push(`检索 MRR: ${metrics.mrr.toFixed(3)}`);
  }
  if (options.chat) {
    lines.push(
      counts.answerable === 0
        ? '引用准确率: —（本次样本不含可回答题目）'
        : `引用准确率: ${percent(metrics.citationAccuracy)}  [${scTag} 目标 ≥ ${Math.round(citationMin * 100)}%] ${(metrics.citationAccuracy ?? 0) >= citationMin ? 'PASS' : 'FAIL'}`,
    );
    if (counts.unanswerable === 0) {
      lines.push('无答案拒答率: —（本次样本不含无答案题目）');
    } else {
      lines.push(
        `无答案拒答率: ${percent(metrics.refusalRate)}（${counts.unanswerable} 题）  [${isCode ? 'SC-C03' : 'SC-004'} 目标 ≥ ${Math.round(refusalMin * 100)}%] ${(metrics.refusalRate ?? 0) >= refusalMin ? 'PASS' : 'FAIL'}`,
      );
    }
    if (isCode) {
      if (crossTotal === 0) {
        lines.push('跨文件题: —（本次样本不含跨文件题）');
      } else {
        lines.push(
          `跨文件题: ${metrics.crossFilePassed ?? 0}/${crossTotal} 通过（${percent(metrics.crossFilePassRate ?? null)}）  [SC-C03 目标 ≥ ${CODE_MIN_CROSS_PASS} 题经工具链答对] ${(metrics.crossFilePassed ?? 0) >= CODE_MIN_CROSS_PASS ? 'PASS' : 'FAIL'}`,
        );
      }
    }
  } else {
    lines.push('引用准确率: 已跳过（--no-chat）');
    lines.push('无答案拒答率: 已跳过（--no-chat）');
    if (isCode) lines.push('跨文件题: 已跳过（--no-chat）');
  }

  lines.push('');
  if (writtenBaseline) {
    lines.push(`已写入基线：${path.relative(process.cwd(), options.baselinePath)}`);
  } else if (baselineLoaded && baseline && !limited) {
    lines.push(
      `基线对比（${path.relative(process.cwd(), options.baselinePath)}，生成于 ${baseline.generatedAt}）：`,
    );
    lines.push(
      `  ${hitLabel}@${baseline.topK}: ${percent(baseline.metrics.hitRate)} → ${percent(metrics.hitRate)}（${formatDelta(metrics.hitRate, baseline.metrics.hitRate)}）`,
    );
    lines.push(
      `  MRR: ${baseline.metrics.mrr.toFixed(3)} → ${metrics.mrr.toFixed(3)}（${formatDeltaValue(metrics.mrr, baseline.metrics.mrr)}）`,
    );
    if (options.chat) {
      lines.push(
        `  引用准确率: ${percent(baseline.metrics.citationAccuracy)} → ${percent(metrics.citationAccuracy)}（${formatDelta(metrics.citationAccuracy, baseline.metrics.citationAccuracy)}）`,
      );
      lines.push(
        `  无答案拒答率: ${percent(baseline.metrics.refusalRate)} → ${percent(metrics.refusalRate)}（${formatDelta(metrics.refusalRate, baseline.metrics.refusalRate)}）`,
      );
      if (isCode) {
        lines.push(
          `  跨文件题通过率: ${percent(baseline.metrics.crossFilePassRate ?? null)} → ${percent(metrics.crossFilePassRate ?? null)}（${formatDelta(metrics.crossFilePassRate ?? null, baseline.metrics.crossFilePassRate ?? null)}）`,
        );
      }
    }
  } else if (!limited && !options.updateBaseline) {
    lines.push(
      `未找到基线文件 ${path.relative(process.cwd(), options.baselinePath)}；可加 --update-baseline 记录本次结果。`,
    );
  }

  const retrievalMisses = results.filter(
    (result) => result.item.answerable && result.matchedRank === null,
  );
  if (retrievalMisses.length > 0) {
    lines.push('');
    lines.push(`检索未命中（${retrievalMisses.length} 题，展示最多 8 题）：`);
    for (const miss of retrievalMisses.slice(0, 8)) {
      const expected =
        miss.item.expected_files.length > 0
          ? miss.item.expected_files.join(', ')
          : miss.item.expected_sources
              .map((source) =>
                source.page !== undefined && source.page !== null
                  ? `${source.document}#p${source.page}`
                  : source.document,
              )
              .join(', ');
      lines.push(
        `  - ${miss.item.id} ${miss.item.question} | 期望 ${expected} | top: ${miss.topSources.join(', ') || '无结果'}`,
      );
    }
  }

  if (options.chat) {
    const citationMisses = results.filter(
      (result) => result.item.answerable && result.citationMatched === false,
    );
    if (citationMisses.length > 0) {
      lines.push('');
      lines.push(`引用未命中答案来源（${citationMisses.length} 题，展示最多 8 题）：`);
      for (const miss of citationMisses.slice(0, 8)) {
        lines.push(
          `  - ${miss.item.id} ${miss.item.question} | 引用 ${miss.citationCount ?? 0} 条${miss.errorText ? ` | error: ${miss.errorText}` : ''}`,
        );
      }
    }

    if (isCode) {
      const crossMisses = results.filter(
        (result) => result.item.answerable && result.item.cross_file && result.crossFilePassed !== true,
      );
      if (crossMisses.length > 0) {
        lines.push('');
        lines.push(`跨文件题未通过（${crossMisses.length} 题，展示最多 8 题）：`);
        for (const miss of crossMisses.slice(0, 8)) {
          const missing = missingKeywords(miss.answer ?? '', miss.item.answer_keywords);
          const sourceHit = miss.matchedRank !== null || miss.citationMatched === true;
          const snippet = (miss.answer ?? '').replace(/\s+/g, ' ').slice(0, 120);
          lines.push(
            `  - ${miss.item.id} ${miss.item.question} | 检索 ${miss.matchedRank !== null ? `#${miss.matchedRank}` : '✗'} | 引用 ${miss.citationMatched ? '✓' : '✗'} | 来源命中 ${sourceHit ? '✓' : '✗'} | 缺失关键词 ${missing.join(', ') || '无'} | 回答：${snippet || '（空）'}`,
          );
        }
      }
    }

    const refusalMisses = results.filter(
      (result) => !result.item.answerable && result.refused === false,
    );
    if (refusalMisses.length > 0) {
      lines.push('');
      lines.push(`无答案拒答失败（${refusalMisses.length} 题）：`);
      for (const miss of refusalMisses.slice(0, 8)) {
        const snippet = (miss.answer ?? '').replace(/\s+/g, ' ').slice(0, 100);
        lines.push(
          `  - ${miss.item.id} ${miss.item.question} | 引用 ${miss.citationCount ?? 0} 条 | 回答：${snippet || '（空）'}`,
        );
      }
    }
  }

  const problems: string[] = [];
  if (!limited) {
    if (isCode) {
      if (input.items.length < CODE_MIN_TOTAL) {
        problems.push(`黄金集题目不足 ${CODE_MIN_TOTAL} 题（当前 ${input.items.length}）`);
      }
      if (counts.unanswerable < CODE_MIN_UNANSWERABLE) {
        problems.push(`无答案题目不足 ${CODE_MIN_UNANSWERABLE} 题（当前 ${counts.unanswerable}）`);
      }
      if (crossTotal < CODE_MIN_CROSS_FILE) {
        problems.push(`跨文件题不足 ${CODE_MIN_CROSS_FILE} 题（当前 ${crossTotal}）`);
      }
      if (metrics.hitRate < hitMin) {
        problems.push(`${hitLabel}@${options.topK} 低于 ${Math.round(hitMin * 100)}%`);
      }
      if (options.chat) {
        if ((metrics.citationAccuracy ?? 0) < citationMin) {
          problems.push(`引用准确率低于 ${Math.round(citationMin * 100)}%`);
        }
        if ((metrics.refusalRate ?? 0) < refusalMin) {
          problems.push(`无答案拒答率低于 ${Math.round(refusalMin * 100)}%`);
        }
        if (
          crossTotal >= CODE_MIN_CROSS_FILE &&
          (metrics.crossFilePassed ?? 0) < CODE_MIN_CROSS_PASS
        ) {
          problems.push(
            `跨文件题通过数低于 ${CODE_MIN_CROSS_PASS} 题（当前 ${metrics.crossFilePassed ?? 0}/${crossTotal}）`,
          );
        }
      }
    } else {
      if (counts.answerable < MIN_ANSWERABLE) {
        problems.push(`有答案题目不足 ${MIN_ANSWERABLE} 题（当前 ${counts.answerable}）`);
      }
      if (metrics.hitRate < SC_HIT_RATE_MIN) {
        problems.push(`hit rate@${options.topK} 低于 90%`);
      }
      if (options.chat) {
        if (counts.unanswerable < MIN_UNANSWERABLE) {
          problems.push(`无答案题目不足 ${MIN_UNANSWERABLE} 题（当前 ${counts.unanswerable}）`);
        }
        if ((metrics.citationAccuracy ?? 0) < SC_CITATION_ACCURACY_MIN) {
          problems.push('引用准确率低于 90%');
        }
        if ((metrics.refusalRate ?? 0) < SC_REFUSAL_RATE_MIN) {
          problems.push('无答案拒答率低于 80%');
        }
      }
    }
  }

  lines.push('');
  if (limited) {
    lines.push('抽样模式不判定通过阈值、不写入基线。');
  } else if (problems.length === 0) {
    if (isCode) {
      lines.push(
        options.chat
          ? '结论：PASS（SC-C03 达标）'
          : '结论：PASS（仅检索指标达标；问答与跨文件指标已跳过 --no-chat）',
      );
    } else {
      lines.push(
        options.chat
          ? '结论：PASS（SC-003 / SC-004 达标）'
          : '结论：PASS（仅检索指标达标；问答指标已跳过 --no-chat）',
      );
    }
  } else {
    lines.push(`结论：FAIL — ${problems.join('；')}`);
  }
  lines.push('===============================================');
  console.log(lines.join('\n'));
  return problems.length === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  await loadDotEnv();
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!options.email || !options.password) {
    throw new Error('缺少管理员账号：请设置 ADMIN_EMAIL / ADMIN_PASSWORD，或传入 --email / --password');
  }

  const golden = await loadGolden(options.goldenPath);
  const mode = golden.mode;
  const allItems = golden.items;
  let selectedItems = allItems;
  if (options.only) {
    const known = new Set(allItems.map((item) => item.id));
    const unknownIds = options.only.filter((id) => !known.has(id));
    if (unknownIds.length > 0) {
      throw new Error(`--only 包含不存在的题目 id：${unknownIds.join(', ')}`);
    }
    const wanted = new Set(options.only);
    selectedItems = allItems.filter((item) => wanted.has(item.id));
  }
  const items = options.limit ? selectedItems.slice(0, options.limit) : selectedItems;
  const limited = options.limit !== null || options.only !== null;
  if (limited) {
    console.log(
      `抽样模式：本次执行 ${items.length} 题${options.only ? `（--only：${options.only.join(',')}）` : `（前 ${items.length}/${allItems.length}）`}，共 ${allItems.length} 题`,
    );
  }

  const token = await apiLogin(options.baseUrl, options.email, options.password);
  const kbs = await listKnowledgeBases(options.baseUrl, token);
  const kbByName = new Map(kbs.map((kb) => [kb.name, kb.id]));
  const neededKbs = [...new Set(items.map((item) => item.kb))];
  const missingKbs = neededKbs.filter((name) => !kbByName.has(name));
  if (missingKbs.length > 0) {
    throw new Error(
      `找不到黄金集需要的知识库：${missingKbs.join('、')}。当前知识库：${kbs.map((kb) => kb.name).join('、') || '无'}`,
    );
  }

  const lineCounts = new Map<string, Map<string, number | null>>();
  if (mode === 'code') {
    for (const name of neededKbs) {
      const kbId = kbByName.get(name)!;
      const docs = await listDocuments(options.baseUrl, token, kbId);
      lineCounts.set(
        kbId,
        new Map(
          docs.map((doc) => [
            doc.filename,
            typeof doc.lineCount === 'number' ? doc.lineCount : null,
          ]),
        ),
      );
    }
  }

  if (mode === 'code') {
    for (const item of items) {
      const fileCounts = lineCounts.get(kbByName.get(item.kb)!);
      for (const file of item.expected_files) {
        if (fileCounts && !fileCounts.has(file)) {
          console.warn(`警告：题目 ${item.id} 的预期文件不在知识库同步结果中：${file}`);
        }
      }
    }
  }

  const results: ItemResult[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const kbId = kbByName.get(item.kb)!;
    const prefix = `[${String(index + 1).padStart(2, ' ')}/${items.length}] ${item.id}`;

    const hits = await searchQuestion(options.baseUrl, token, item.question, [kbId], options.topK);
    let matchedRank: number | null = null;
    if (item.answerable) {
      const matchIndex =
        mode === 'code'
          ? hits.findIndex((hit) => item.expected_files.includes(hit.documentName))
          : hits.findIndex((hit) => matchesAnySource(hit, item.expected_sources));
      matchedRank = matchIndex >= 0 ? matchIndex + 1 : null;
    }
    const topSources = hits.slice(0, 3).map(formatSource);

    const result: ItemResult = { item, matchedRank, topSources };

    let chatNote = '问答已跳过';
    if (options.chat) {
      const { conversationId, outcome } = await askChat(options.baseUrl, token, [kbId], item.question);
      try {
        result.answer = outcome.text;
        result.citationCount = outcome.citations.length;
        result.errorText = outcome.errorText;
        if (item.answerable) {
          if (mode === 'code') {
            const fileCounts = lineCounts.get(kbId);
            result.citationMatched = outcome.citations.some(
              (citation) =>
                item.expected_files.includes(citation.documentName) &&
                isCitationLineValid(citation, fileCounts?.get(citation.documentName)),
            );
            if (item.cross_file) {
              const sourceHit = matchedRank !== null || result.citationMatched === true;
              const keywordsMatched =
                missingKeywords(outcome.text ?? '', item.answer_keywords).length === 0;
              result.crossFilePassed = sourceHit && keywordsMatched;
            }
          } else {
            result.citationMatched = outcome.citations.some((citation) =>
              matchesAnySource(citation, item.expected_sources),
            );
          }
          chatNote = result.citationMatched
            ? `引用✓(${outcome.citations.length})`
            : `引用✗(${outcome.citations.length})`;
          if (item.cross_file) {
            chatNote += result.crossFilePassed ? ' 跨文件✓' : ' 跨文件✗';
          }
        } else {
          result.refused =
            looksLikeExplicitNotFound(outcome.text) &&
            outcome.citations.length === 0 &&
            !outcome.errorText;
          chatNote = result.refused ? '拒答✓' : '拒答✗';
        }
      } finally {
        if (conversationId) {
          const cleaned = await deleteConversation(options.baseUrl, token, conversationId);
          if (!cleaned) {
            console.warn(`警告：临时会话 ${conversationId} 清理失败，请手动删除`);
          }
        }
      }
    }

    const retrievalNote = item.answerable
      ? matchedRank !== null
        ? `检索#${matchedRank}`
        : '检索✗'
      : '检索-';
    console.log(`${prefix} ${retrievalNote.padEnd(6)} ${chatNote}  ${item.question.slice(0, 26)}`);
    results.push(result);
  }

  const answerable = results.filter((result) => result.item.answerable);
  const unanswerable = results.filter((result) => !result.item.answerable);
  const hitCount = answerable.filter((result) => result.matchedRank !== null).length;
  const hitRate = answerable.length > 0 ? hitCount / answerable.length : 0;
  const mrr =
    answerable.length > 0
      ? answerable.reduce(
          (sum, result) => sum + (result.matchedRank ? 1 / result.matchedRank : 0),
          0,
        ) / answerable.length
      : 0;
  const citationAccuracy =
    options.chat && answerable.length > 0
      ? answerable.filter((result) => result.citationMatched).length / answerable.length
      : null;
  const refusalRate =
    options.chat && unanswerable.length > 0
      ? unanswerable.filter((result) => result.refused).length / unanswerable.length
      : null;

  const crossResults = answerable.filter((result) => result.item.cross_file);
  const crossFileTotal = crossResults.length;
  const crossFilePassed = crossResults.filter((result) => result.crossFilePassed === true).length;
  const crossFilePassRate =
    options.chat && crossFileTotal > 0 ? crossFilePassed / crossFileTotal : null;

  const metrics: Metrics =
    mode === 'code'
      ? {
          hitRate,
          mrr,
          citationAccuracy,
          refusalRate,
          crossFilePassRate,
          crossFilePassed,
          crossFileTotal,
        }
      : { hitRate, mrr, citationAccuracy, refusalRate };
  const counts = { answerable: answerable.length, unanswerable: unanswerable.length };
  const baselineFile: BaselineFile = {
    generatedAt: new Date().toISOString(),
    topK: options.topK,
    counts,
    metrics,
  };

  let baseline: BaselineFile | null = null;
  let baselineLoaded = false;
  if (existsSync(options.baselinePath)) {
    try {
      baseline = JSON.parse(await readFile(options.baselinePath, 'utf8')) as BaselineFile;
      baselineLoaded = true;
    } catch {
      console.warn(`警告：无法解析基线文件 ${options.baselinePath}，将忽略基线对比`);
    }
  }

  let writtenBaseline = false;
  if (options.updateBaseline && !limited) {
    await writeFile(options.baselinePath, `${JSON.stringify(baselineFile, null, 2)}\n`, 'utf8');
    writtenBaseline = true;
  }

  const exitCode = printReport({
    options,
    mode,
    items,
    results,
    metrics,
    counts,
    baseline,
    baselineLoaded,
    writtenBaseline,
    limited,
  });
  process.exitCode = exitCode;
}

main().catch((error: unknown) => {
  console.error(`评测失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
