import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface ExpectedSource {
  document: string;
  page?: number | null;
  headingPath?: string | null;
}

interface GoldenItem {
  id: string;
  kb: string;
  question: string;
  answerable: boolean;
  answer_keywords: string[];
  expected_sources: ExpectedSource[];
}

interface RetrievalResult {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  headingPath: string | null;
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
  answer?: string;
  citationCount?: number;
  errorText?: string | null;
}

interface Metrics {
  hitRate: number;
  mrr: number;
  citationAccuracy: number | null;
  refusalRate: number | null;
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

const NOT_FOUND_PATTERN =
  /未(?:在所选知识库中)?找到|没有找到|未能找到|无法回答|无法确定|未提及|没有提及|无法从|资料不足|不包含相关|没有相关/;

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
  4. 输出报告并与 eval/baseline.json 对比；SC-003/SC-004 不达标时以非零码退出。`;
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

async function loadGolden(filePath: string): Promise<GoldenItem[]> {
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

  const seenIds = new Set<string>();
  return lines.map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `黄金集第 ${index + 1} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const item = parsed as Partial<GoldenItem>;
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
    };
  });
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

function looksLikeExplicitNotFound(text: string): boolean {
  return NOT_FOUND_PATTERN.test(text.replace(/\s+/g, ' '));
}

function formatSource(candidate: {
  documentName: string;
  page: number | null;
  headingPath: string | null;
}): string {
  const parts = [candidate.documentName];
  if (candidate.page !== null) parts.push(`p${candidate.page}`);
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
  items: GoldenItem[];
  results: ItemResult[];
  metrics: Metrics;
  counts: { answerable: number; unanswerable: number };
  baseline: BaselineFile | null;
  baselineLoaded: boolean;
  writtenBaseline: boolean;
  limited: boolean;
}): number {
  const { options, results, metrics, counts, baseline, baselineLoaded, writtenBaseline, limited } =
    input;
  const lines: string[] = [];
  lines.push('');
  lines.push('================ 黄金集评测报告 ================');
  lines.push(
    `样本：共 ${input.items.length} 题（有答案 ${counts.answerable}，无答案 ${counts.unanswerable}）  topK=${options.topK}  模式=${options.chat ? '检索+问答' : '仅检索（--no-chat）'}${limited ? '  抽样模式' : ''}`,
  );
  if (options.chat) {
    lines.push(
      '说明：问答引用的检索 topK 取服务端配置（RETRIEVAL_TOP_K），请保持与 --top-k 一致以便对照。',
    );
  }
  lines.push('');
  if (counts.answerable === 0) {
    lines.push('检索 hit rate@K: —（本次样本不含可回答题目）');
    lines.push('检索 MRR: —');
  } else {
    lines.push(
      `检索 hit rate@${options.topK}: ${percent(metrics.hitRate)}（${Math.round(metrics.hitRate * counts.answerable)}/${counts.answerable}）  [SC-003 目标 ≥ 90%] ${metrics.hitRate >= SC_HIT_RATE_MIN ? 'PASS' : 'FAIL'}`,
    );
    lines.push(`检索 MRR: ${metrics.mrr.toFixed(3)}`);
  }
  if (options.chat) {
    lines.push(
      counts.answerable === 0
        ? '引用准确率: —（本次样本不含可回答题目）'
        : `引用准确率: ${percent(metrics.citationAccuracy)}  [SC-003 目标 ≥ 90%] ${(metrics.citationAccuracy ?? 0) >= SC_CITATION_ACCURACY_MIN ? 'PASS' : 'FAIL'}`,
    );
    if (counts.unanswerable === 0) {
      lines.push('无答案拒答率: —（本次样本不含无答案题目）');
    } else {
      lines.push(
        `无答案拒答率: ${percent(metrics.refusalRate)}（${counts.unanswerable} 题）  [SC-004 目标 ≥ 80%] ${(metrics.refusalRate ?? 0) >= SC_REFUSAL_RATE_MIN ? 'PASS' : 'FAIL'}`,
      );
    }
  } else {
    lines.push('引用准确率: 已跳过（--no-chat）');
    lines.push('无答案拒答率: 已跳过（--no-chat）');
  }

  lines.push('');
  if (writtenBaseline) {
    lines.push(`已写入基线：${path.relative(process.cwd(), options.baselinePath)}`);
  } else if (baselineLoaded && baseline && !limited) {
    lines.push(
      `基线对比（${path.relative(process.cwd(), options.baselinePath)}，生成于 ${baseline.generatedAt}）：`,
    );
    lines.push(
      `  hit rate@${baseline.topK}: ${percent(baseline.metrics.hitRate)} → ${percent(metrics.hitRate)}（${formatDelta(metrics.hitRate, baseline.metrics.hitRate)}）`,
    );
    lines.push(
      `  MRR: ${baseline.metrics.mrr.toFixed(3)} → ${metrics.mrr.toFixed(3)}（${formatDeltaValue(metrics.mrr, baseline.metrics.mrr)}）`,
    );
    if (options.chat) {
      lines.push(
        `  引用准确率: ${percent(baseline.metrics.citationAccuracy)} → ${percent(metrics.citationAccuracy)}（${formatDelta(metrics.citationAccuracy, baseline.metrics.citationAccuracy)}）`,
      );
    }
    if (options.chat) {
      lines.push(
        `  无答案拒答率: ${percent(baseline.metrics.refusalRate)} → ${percent(metrics.refusalRate)}（${formatDelta(metrics.refusalRate, baseline.metrics.refusalRate)}）`,
      );
    }
  } else if (!limited && !options.updateBaseline) {
    lines.push(
      `未找到基线文件 ${path.relative(process.cwd(), options.baselinePath)}；可加 --update-baseline 记录本次结果。`,
    );
  }

  const retrievalMisses = results.filter((result) => result.item.answerable && result.matchedRank === null);
  if (retrievalMisses.length > 0) {
    lines.push('');
    lines.push(`检索未命中（${retrievalMisses.length} 题，展示最多 8 题）：`);
    for (const miss of retrievalMisses.slice(0, 8)) {
      const expected = miss.item.expected_sources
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

  lines.push('');
  if (limited) {
    lines.push('抽样模式不判定通过阈值、不写入基线。');
  } else if (problems.length === 0) {
    lines.push(
      options.chat
        ? '结论：PASS（SC-003 / SC-004 达标）'
        : '结论：PASS（仅检索指标达标；问答指标已跳过 --no-chat）',
    );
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

  const allItems = await loadGolden(options.goldenPath);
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

  const results: ItemResult[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const kbId = kbByName.get(item.kb)!;
    const prefix = `[${String(index + 1).padStart(2, ' ')}/${items.length}] ${item.id}`;

    const hits = await searchQuestion(options.baseUrl, token, item.question, [kbId], options.topK);
    let matchedRank: number | null = null;
    if (item.answerable) {
      const matchIndex = hits.findIndex((hit) => matchesAnySource(hit, item.expected_sources));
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
          result.citationMatched = outcome.citations.some((citation) =>
            matchesAnySource(citation, item.expected_sources),
          );
          chatNote = result.citationMatched
            ? `引用✓(${outcome.citations.length})`
            : `引用✗(${outcome.citations.length})`;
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

  const metrics: Metrics = { hitRate, mrr, citationAccuracy, refusalRate };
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
