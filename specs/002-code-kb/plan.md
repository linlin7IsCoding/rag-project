# Implementation Plan: 代码知识库（GitHub 仓库）

**Feature Branch**: `002-code-kb` | **Date**: 2026-12-31 | **Spec**: [spec.md](./spec.md)
**Input**: 在 001 RAG MVP 基础上增加 GitHub 代码知识库：仓库同步、代码感知切分、符号索引、带行号引用、跨文件 Agent 工具与代码评测。

## Summary

本方案不改动 001 的主链路，以“增量扩展”方式接入代码知识库：
1. **接入**：新建 `type='code'` 的知识库时填写 GitHub 仓库地址与可选 ref；服务端异步任务拉取 tarball 快照，按内容哈希增量更新（未变文件不重嵌入），状态与文件列表可见。
2. **切分与索引**：`web-tree-sitter`（WASM）解析 TS/TSX/JS/JSX/Python，按函数/类/方法/模块切块并保留行号与符号；新增 `code_symbols`、`code_imports`；复用现有 `documents`/`chunks`/`citations` 与 `BAAI/bge-m3`（1024 维）。
3. **检索与引用**：混合检索（dense + identifier-aware sparse + RRF）不变，返回代码元数据；引用快照记录 `path` 与 `startLine-endLine`。
4. **跨文件问答**：当所选知识库有代码文件时，Agent 额外获得 `read_code_file` 与 `find_code_references` 工具（受 `AGENT_MAX_CODE_READS` 预算约束），回答仍走“仅按实际 `[n]` 引用”的口径。
5. **评测**：新增代码黄金集与评测指标（文件命中率、引用准确率、拒答率、跨文件题），001 文档黄金集回归不得下降。

## Technical Context

- **语言/框架**：TypeScript strict ESM（Node 24+）、Fastify 5 + Zod 4 + Drizzle + postgres.js + pg-boss v12；LangChain `createAgent` + `ChatDeepSeek`；前端 React 19 + TanStack Query + AI Elements。
- **存储**：单一 PostgreSQL 17 + pgvector（不新增基础设施组件）。
- **新增依赖**（均为纯 JS/WASM，满足 NFR-C04）：
  - `tar-stream`（+ Node 内置 `node:zlib`）：流式解压 tarball（实现时验证版本与 API；不用原生 `tar` 二进制）。
  - `web-tree-sitter` + `tree-sitter-wasms`：WASM 语法（typescript/tsx/javascript/python）；实现时验证 wasm 路径，加载失败降级按行切分。
- **复用现有**：`EmbeddingProvider`（SiliconFlow BGE-M3 / FakeEmbedding）、`hybridSearch`、`CitationRegistry`、`pg-boss` worker、`documents` 状态机、`eval/run.ts` 框架。
- **测试**：vitest + 真实测试库（`rag_test`）；GitHub 客户端以 `fetchImpl` 注入 + 测试内生成 tarball fixture；Worker 同步逻辑通过依赖注入的 fake GitHub client + FakeEmbedding 做集成测试。

## Constitution Check

| 原则 | 检查项 | 结论 |
|---|---|---|
| I. 规格先行 | 本变更先产出 `002-code-kb/spec.md`、`plan.md`、`tasks.md`、`data-model.md`、`research.md`、`contracts/openapi.yaml` | PASS |
| II. 契约先行与类型安全 | 新增/变更接口先写入 `contracts/openapi.yaml`；外部输入（创建请求、GitHub API 响应、tarball 条目）全部 Zod/显式校验；表结构用 Drizzle 迁移 `0001_code_kb` | PASS |
| III. 最小组件面 | 不新增 Redis/独立向量库/独立服务；`tar-stream`、`web-tree-sitter` 为应用内库；决策见 `research.md` ADR-001/002 | PASS |
| IV. 可验证的 RAG 质量 | 新增代码黄金集与评测（SC-C03）；引用记录路径+行号可追溯；001 文档黄金集回归（SC-C05） | PASS |
| V. 安全与最小权限 | 仅允许 github.com URL（防 SSRF）；token 仅服务端；tarball 不落盘、条目防路径穿越；失败文案脱敏；工具仅访问所选知识库且受预算限制 | PASS |
| VI. 测试与质量门禁 | 每个阶段含单元/集成测试任务；最后执行 lint/typecheck/test/build | PASS |

无违反宪法的复杂度；无新增基础设施组件（Complexity Tracking 见文末）。

## Project Structure

### Documentation（本次变更）

```text
specs/002-code-kb/
  spec.md                   # 需求与验收（FR-C01..C29, SC-C01..C07）
  plan.md                   # 本文件
  research.md               # ADR-001..007
  data-model.md             # 表结构增量（code_repositories/code_symbols/code_imports 等）
  contracts/openapi.yaml    # 增量 API 契约（实现时同步合并进 001 openapi.yaml）
  tasks.md                  # T101.. 任务拆解
```

### 源码影响范围（repository root）

```text
apps/api/
  drizzle/0001_code_kb.sql                  # 新迁移（drizzle-kit generate 生成后检查）
  src/config/env.ts                         # 新增 GitHub / 代码上限 / 工具预算变量
  src/db/schema.ts                          # 表与列扩展
  src/modules/code/                         # 新增：代码知识库核心模块
    repo-url.ts                             # URL 解析/规范化/校验
    github-client.ts                        # ref→sha、tarball 下载（流式限额）
    file-filter.ts                          # 扩展名/排除规则/二进制判断
    code-tsv.ts                             # 标识符感知分词（入库与查询）
    tree-sitter.ts                          # WASM 加载、符号/import 提取
    code-chunker.ts                         # AST→切片（含超长拆分与降级）
    code-index-writer.ts                    # 单文件事务写入 chunks+symbols+imports
    sync-service.ts                         # 同步编排（diff/批量嵌入/清理/状态）
    store.ts                                # 仓库记录 CRUD 与查询（供工具复用）
    routes.ts                               # 创建代码 KB、同步接口（或并入 kb routes）
  src/modules/ingestion/queue.ts            # 新增 code-repo-sync 队列
  src/worker.ts                             # worker 订阅 code-repo-sync
  src/plugins/embedder.ts / app.ts          # 注入 GitHub client（可测试替换）
  src/modules/knowledge-bases/              # type 字段、创建代码库、DTO/Repository 摘要
  src/modules/documents/                    # 上传拦截（code KB 400）、DTO sourceType/lineCount、删除按 sourceType
  src/modules/retrieval/search.ts           # 返回代码元数据
  src/modules/chat/retrieval-tool.ts        # 代码来源格式化
  src/modules/chat/code-tools.ts            # 新增 read_code_file / find_code_references
  src/modules/chat/citation-registry.ts     # 快照新增 startLine/endLine
  src/modules/chat/prompt.ts                # 追加代码场景指引
  src/modules/chat/service.ts               # 条件注册代码工具、预算、citations 落库新列
  src/modules/conversations/dto.ts          # citation DTO 新增 startLine/endLine
  tests/code-*.test.ts                      # 新增测试
apps/web/src/
  lib/types.ts / lib/api.ts / lib/chat.ts   # 类型、kbApi.sync、工具参数/引用位置格式化
  routes/kb/KbListPage.tsx                  # 创建对话框类型/仓库输入、卡片类型标识
  routes/kb/KbDetailPage.tsx                # 代码库仓库面板 + 同步 + 文件列表（隐藏上传/逐文件操作）
  routes/chat/KbMultiSelect.tsx             # 知识库类型标识
  routes/chat/ChatMessage.tsx               # 新工具标题/展示、引用位置
  routes/retrieval/RetrievalPage.tsx        # 代码元数据展示
eval/
  code-golden.jsonl                         # 代码黄金集（≥15 题）
  code-baseline.json                        # 代码评测基线（实测后写入）
  run.ts                                    # 支持代码黄金集指标
```

## Architecture & Data Flows

### 1. 仓库同步流程（US1）

```mermaid
sequenceDiagram
  participant UI as 浏览器
  participant API as API server
  participant PG as PostgreSQL
  participant Q as pg-boss
  participant W as Worker (sync)
  participant GH as GitHub
  participant EMB as SiliconFlow BGE-M3

  UI->>API: POST /knowledge-bases {type:'code', name, code:{repoUrl, ref?}}
  API->>API: 校验 URL/ref；名称唯一
  API->>PG: tx: 插入 knowledge_bases(type=code) + code_repositories(status=pending)
  API->>Q: 入队 code-repo-sync {repositoryId}（singletonKey）
  API-->>UI: 201 KnowledgeBase（含 repository 摘要）
  UI->>API: 轮询 GET /knowledge-bases/:id / documents
  Q->>W: 投递任务
  W->>PG: 条件更新 status: pending|ready|failed → syncing
  W->>GH: GET /repos/{o}/{r}/commits/{ref|HEAD}（Accept: sha）
  GH-->>W: commitSha
  W->>GH: GET codeload /{o}/{r}/tar.gz/{sha}（流式限额）
  W->>W: 解压过滤：路径安全、扩展名、排除目录、二进制、大小/数量上限
  W->>PG: 读取既有代码文件（filename, content_hash, status）
  W->>W: diff：新增/变更/失败重试 → 处理；未变 → 跳过；已删除路径 → 删除
  W->>PG: upsert 待处理 documents（pending/processing，存 raw_content）
  W->>W: tree-sitter 切分 + 符号/import 提取（失败降级）
  W->>EMB: 全部分片批量嵌入（带上下文头）
  W->>PG: 每文件事务写入 chunks/code_symbols/code_imports + status=ready
  W->>PG: 删除已移除文件；更新 repository（sha/status=ready/计数/时间）
```

**关键规则**：

- 状态机：`pending → syncing → ready | failed`；同步中再次触发接口返回 409；`syncing` 超过 30 分钟（异常退出）允许重新触发（更新状态前判断 `updated_at`，或由任务重试恢复）。
- 增量判定：`contentHash = sha256(path + "\0" + content)`；对比 `(filename, contentHash)`：
  - 相同且 `status='ready'` → 跳过（不解析、不嵌入）；
  - 新增 / 哈希变化 / 既有 `status IN ('pending','processing','failed')` → 重新处理；
  - 库中有而仓库已无的 `source_type='github'` 文档 → 删除（级联 chunks/symbols/imports）。
- 嵌入按“全部分片批量”调用 `embedder.embed(embedTexts)`（provider 内部 32 一批），一次同步尽量少的请求；单文件解析失败仅该文件 `failed`（安全文案“该文件解析失败”），不阻断其他文件。
- 任务失败与重试：pg-boss `retryLimit: 2, retryDelay: 30, expireInSeconds: 1800`；可重试错误（网络、5xx/429）抛出重试；重试耗尽后：仓库 `failed` + 安全文案，遗留 pending/processing 文件置 `failed`（下次同步按“失败重试”重新处理）。每次重试从头 diff，天然幂等。
- 空仓库/无受支持文件：仓库 `ready`、文件数 0，前端给出提示。
- 删除文件/知识库：`source_type='upload'` 才清理本地磁盘；代码文件只删数据库行。
- 同步日志：`{ repositoryId, kbId, commitSha, processed, skipped, deleted, failed, skippedByReason, durationMs }`；不含 token/代码内容。

### 2. 代码切分与符号索引（US2/US3）

**语言与文件过滤**（`file-filter.ts`）：

- 支持扩展名 → `language`：`.ts→typescript`、`.tsx→tsx`、`.js/.mjs/.cjs→javascript`、`.jsx→jsx`、`.py→python`。
- 排除目录/文件名：`node_modules`、`.git`、`dist`、`build`、`coverage`、`vendor`、`.next`、`.turbo`、`pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`、`*.min.js`、`*.d.ts`？——`*.d.ts` 保留（类型信息有用）。
- 跳过：符号链接/非普通文件、含 NUL 字节或非法 UTF-8 的二进制、单文件超过 `CODE_MAX_FILE_BYTES`、文件数超过 `CODE_MAX_FILES`、总字节超过 `CODE_MAX_TOTAL_BYTES`；tarball 条目名剥离首段仓库目录后，含 `..`/绝对路径的条目直接跳过。
- 统计跳过原因计数（unsupported / excluded / binary / too_large / limit / unsafe_path）写入日志。

**代码切分**（`code-chunker.ts` + `tree-sitter.ts`）：

- 每进程惰性加载一次 `web-tree-sitter` 与语法 wasm；按语言映射 AST 节点：
  - TS/TSX/JS/JSX：`function_declaration`、`class_declaration`（类内 `method_definition`/公用字段箭头函数各自成块，其余成员合并为类级块）、`interface_declaration`、`type_alias_declaration`、`enum_declaration`、顶层 `lexical_declaration` 中的箭头函数（视作 function/variable）。
  - Python：`function_definition`、`class_definition`（方法为 `Class.method`）、`decorated_definition`（含装饰器行）。
  - 其余顶层语句（imports、常量、副作用语句）合并为 `kind='module'` 的模块块（纯 import 且占比很小的模块块可省略，但 `code_imports` 始终记录）。
- 每个切片：`content` = 原始源码行（含起止行，不含上下文头）；`startLine`/`endLine` 1-based 含端点；`symbolName`、`kind`、`qualifiedName`（`Class.method`，嵌套 `Outer.Inner` 以 `.` 连接）；`headingPath` = 符号面包屑（`Class > method`，模块级为 NULL）；`language`。
- 超出 `CHUNK_MAX_TOKENS` 的声明：按行切分为多片（相邻片按 `CHUNK_OVERLAP_TOKENS` 估算行数重叠），每片继承符号名与类型、记录自身行范围；`code_symbols` 记录完整定义范围（chunk 指向首片）。
- 降级：语法树存在错误且无可提取声明，或语言加载失败 → 行窗口切分（`CHUNK_TARGET_TOKENS`/`CHUNK_MAX_TOKENS`/`CHUNK_OVERLAP_TOKENS`，`symbol_kind='module'`，无符号），保证文件仍可被检索。
- 嵌入文本：`文件: {path}\n语言: {language}\n符号: {kind} {qualifiedName}\n\n{content}`（仅嵌入时拼接，不落库）。

**符号与 import 提取**：

- `code_symbols`：上述每个声明一条（name 短名、qualifiedName、kind、language、startLine/endLine、documentId、chunkId 首片）。
- `code_imports`：TS/JS `import ... from 'x'`、`export ... from 'x'`、`require('x')` 字面量（可选）；Python `import x`、`from x import y`；记录 `specifier`、`imported_names`、`is_type_only`、`line`。
- 本地解析（resolve）：相对路径按文件目录解析；TS 的 `./x.js` 映射尝试 `.ts/.tsx`；尝试扩展名 `[.ts,.tsx,.js,.jsx,.mjs,.cjs,.py]` 与 `/index.*`、`/__init__.py`；Python 绝对导入按仓库根目录解析。只在本次同步的文件集合内解析，失败为 NULL。

**数据库写入**（`code-index-writer.ts`）：

- `replaceCodeFileIndex(tx 内)`：锁定 document 行 → 删除旧 chunks（级联 symbols/imports）→ 批量插入 chunks（含 embedding）→ 按 chunkIndex 建立 id 映射插入 `code_symbols`/`code_imports` → 更新 document（ready、chunkCount、lineCount、processedAt、errorMessage=null）。
- 嵌入计算在事务外完成，避免长事务占用连接与行锁。

### 3. 检索、引用与代码分词（US2）

- **检索 SQL**（`retrieval/search.ts`）：在 `SELECT` 中追加 `d.source_type, c.start_line, c.end_line, c.language, c.symbol_name, c.symbol_kind`；排序与 RRF 不变（`d.status='ready'` 条件对文档与代码文件一致）。
- **`RetrievalResult` 扩展**：`sourceType: 'upload' | 'github'`、`startLine/endLine/language/symbolName/symbolKind`（可空）。既有字段不变，文档切片值为 `upload`/null。
- **代码分词**（`code-tsv.ts`）：
  - 入库：`segmentCodeForTsv(code) = [segmentForTsv(code), identifierTokens(code)].join(' ')`；`identifierTokens` 按非字母数字切词，并对每个标识符保留原文 + 拆分驼峰/下划线/数字边界/路径分隔（小写）。
  - 查询：对查询同时应用 `segmentForTsv` 与标识符拆分，交给 `plainto_tsquery('simple', ...)`；实现时用测试验证召回，若拆分 token 导致 AND 过严，则改用 OR 组合的 tsquery（拆分 token 之间 `|`，再与中文分词结果 `&`）。
- **引用**：`CitationSnapshot` 增加 `startLine/endLine`；`citations` 表落库新增列；`data-citations`、`GET /conversations/:id`、`Citation` DTO/前端类型同步新增。
- **工具来源格式**（`retrieval-tool.ts`）：
  - 文档：`[n] 来源：《文件名》第 X 页 / 标题路径\n内容`（不变）。
  - 代码：`[n] 来源：src/a.ts:12-40 · function foo\n<code>`；无符号：`[n] 来源：src/a.ts:1-20\n<code>`。
  - 注册逻辑与 `[n]` 编号规则不变；`referencedIn` 过滤口径不变。

### 4. Agent 代码工具（US3）

**注册条件**：`createChatStream` 查询所选 `kbIds` 是否存在 `source_type='github' AND status='ready'` 的文档；存在则：
- 创建 `read_code_file`、`find_code_references` 两个工具加入 `createAgent({ tools })`；
- 系统提示追加 `CODE_AGENT_PROMPT`（见下）；不存在则行为与 001 完全一致。

**预算**：`AGENT_MAX_CODE_READS`（默认 4）为两个代码工具的共享调用预算；超限返回 `TOOL_LIMIT_MESSAGE`（复用已有提示“检索次数已达上限…”或代码专用文案），不抛错。检索工具预算 `AGENT_MAX_SEARCH_CALLS` 不变。递归步数上限沿用 `AGENT_RECURSION_LIMIT`（默认 8；典型 1 检索 + 2 读取 + 回答 = 4 步）。

**`read_code_file`**：

- 参数：`{ path: string, startLine?: int≥1, endLine?: int≥1, repository?: string }`。
- 解析目标：在所选代码知识库的 ready github 文件里按 `filename = 规范化 path` 查找（去掉前导 `./`、`/`）；`repository` 可匹配 `owner/repo`（含 repoUrl）或知识库名称。
  - 未找到 → `未找到文件：{path}（请确认已选择对应代码知识库且已同步）`；
  - 命中多个仓库且未指定 `repository` → 返回候选清单（`owner/repo（知识库名）`）并提示指定，不随机选。
- 行范围：`startLine`/`endLine` 夹紧到 `[1, lineCount]`，跨度超过 `CODE_READ_MAX_LINES`（默认 200）时截断并在末尾注明“已截断到第 X 行，可指定 startLine 继续读取”。
- 未指定范围：`lineCount ≤ CODE_READ_MAX_LINES` 返回全文；否则返回文件大纲（`L{start}-L{end} {kind} {qualifiedName}` 列表 + 总行数 + 提示用 `startLine` 读取具体段落）；无符号（降级文件）返回前 `CODE_READ_MAX_LINES` 行 + 截断说明。
- 输出：`文件：{path}（{owner}/{repo}，共 {lineCount} 行）\n{行号}: {代码行}\n...`，后附本次范围覆盖的切片引用列表：`[n] 来源：{path}:{chunkStart}-{chunkEnd}（{kind} {symbolName}）`（不重复代码正文）。覆盖切片通过 `CitationRegistry.register` 注册（`rrfScore: 0`，`page: null`，`headingPath` 为符号面包屑）。
- 预算：每次调用计 1 次。

**`find_code_references`**：

- 参数：`{ symbol: string (1..200), repository?: string }`；允许限定名（`Class.method`），使用部分（usage）匹配取最后一段短名并校验 `/^[A-Za-z_$][\w$]*$/`。
- 定义：查询所选知识库（可限定 repository）的 `code_symbols`（`lower(name)=lower(symbol)` 或 `lower(qualified_name)=lower(symbol)`），最多 10 条，返回 `path:start-end kind qualifiedName`，并注册对应切片引用。
- 使用位置：在所选知识库 ready 代码切片中做标识符词边界匹配（Postgres 正则 `\m...\M`，大小写敏感，短名需转义正则元字符），每条命中计算行号（`chunk.startLine + 行偏移`）与上下各 2 行片段；同一文件相邻/重复命中合并，最多 20 条（超出注明“仅展示前 20 处”）；每条注册引用并带 `[n]`。
- 输出示例：
  ```text
  符号 createChatStream 共找到 1 处定义、5 处使用：
  定义：
  - [1] apps/api/src/modules/chat/service.ts:139-... · function createChatStream
  使用位置：
  - [2] apps/api/src/modules/chat/routes.ts:67
        67: const result = await createChatStream(
  ```
- 预算：每次调用计 1 次（与 `read_code_file` 共享）。

**系统提示**（`prompt.ts` 追加，仅代码工具启用时）：

```text
补充（代码知识库）：
4. 代码来源标注为“路径:起止行 · 类型 符号名”，引用时保持 [n] 不变；不要编造文件路径或行号。
5. 问题涉及“在哪定义、被谁调用、跨文件流程”时，可先检索，再调用 read_code_file 读取相关行范围或 find_code_references 查找符号引用；在工具预算内优先查证，不要臆测未读取的代码。
6. 回答中提及代码位置时写明相对路径与行号范围，例如 apps/api/src/x.ts:10-42。
```

**可用性判断不变**：所选知识库无任何 ready 文档（含代码文件）时，仍直接返回固定“未找到”提示，不调用模型。

### 5. 前端（US1–US3）

- **类型与 API**（`lib/types.ts`、`lib/api.ts`）：
  - `KnowledgeBaseType = 'document' | 'code'`；`CodeRepositorySummary`；`KnowledgeBase` 增加 `type`、`repository: CodeRepositorySummary | null`。
  - `kbApi.create` 输入扩展 `{ name, description?, type?: KnowledgeBaseType, code?: { repoUrl: string; ref?: string } }`；新增 `kbApi.sync(kbId)` → `POST /knowledge-bases/:kbId/sync` 返回 `{ status: 'pending' }`。
  - `DocumentItem` 增加 `sourceType`、`lineCount`；`Citation`、`RetrievalResult` 增加 `sourceType`、`startLine`、`endLine`、`language`、`symbolName`、`symbolKind`。
- **知识库列表**（`KbListPage.tsx`）：
  - 创建对话框增加“类型”选择（文档知识库 / 代码知识库）；代码类型显示 GitHub 仓库地址（必填，`placeholder: https://github.com/owner/repo`）与分支/标签（可选）；前端校验 `https://github.com/{owner}/{repo}` 格式并提示。
  - 卡片显示类型 Badge（文档 / 代码）；代码卡片描述下方显示仓库地址（截断 + title）；删除确认文案按类型区分（“文件/切片/符号” vs “文档/切片/原文件”）。
- **知识库详情**（`KbDetailPage.tsx`）：
  - 按 `kb.type === 'code'` 分支：隐藏上传拖拽区与上传逻辑；展示仓库面板（仓库链接、分支或默认分支、短 commit、状态 Badge pending/syncing/ready/failed、最近同步时间、文件/切片计数、失败原因、错误重试提示、“同步最新代码”按钮；同步中按钮 disabled；ready 且 fileCount=0 时展示“未找到受支持的代码文件（支持 .ts/.tsx/.js/.jsx/.mjs/.cjs/.py）”）。
  - 文件表格（复用 Table 组件）：列 = 文件路径、状态、切片数/行数、大小、失败原因（路径下小字）；无操作列（代码文件只随仓库同步增删）；上传文档表格保持原样。
  - 轮询：`repository.status` 为 `pending/syncing` 或存在 active 文档时每 2s 刷新详情与文件列表；结束后失效 `['knowledge-bases']`。
- **对话与引用**：
  - `KbMultiSelect` 选项与选中项在名称旁显示小标签（文档/代码）。
  - `ChatMessage.tsx`：`ToolPartView` 按 `toolName` 映射标题与参数摘要：`search_knowledge_base`（既有）、“读取代码文件 {path}”、“查找符号引用 {symbol}”；`lib/chat.ts` 的 `extractToolQuery` 泛化为读取 `query/path/symbol`。
  - 引用位置 `formatCitationLocation`：`第 X 页`（文档）→ 仍保留；新增 `第 {startLine}-{endLine} 行`（代码，单行显示 `第 X 行`）；`headingPath` 继续追加。内联引用按钮 aria-label 与来源卡片展示 `《path》` + 位置。
- **检索调试页**（`RetrievalPage.tsx`）：结果卡片对代码切片显示 `language`、`symbolKind + symbolName`、`第 X-Y 行` 徽标，图标按 `sourceType` 切换（文档 FileText / 代码 FileCode2）；文档行为不变。

## Backend Design Details

### 环境变量（`.env.example` 与 `config/env.ts`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GITHUB_TOKEN` | `''` | 可选；私有仓库只读凭据，仅服务端使用 |
| `GITHUB_API_BASE_URL` | `https://api.github.com` | GitHub REST 基址（测试可指向 mock） |
| `GITHUB_TARBALL_BASE_URL` | `https://codeload.github.com` | tarball 下载基址 |
| `CODE_MAX_FILE_BYTES` | `204800` | 单文件上限 200KB |
| `CODE_MAX_FILES` | `1000` | 单仓库文件数上限 |
| `CODE_MAX_TOTAL_BYTES` | `20971520` | 单仓库源码总字节上限 20MB |
| `CODE_MAX_TARBALL_BYTES` | `104857600` | 下载 tarball 上限 100MB |
| `CODE_READ_MAX_LINES` | `200` | `read_code_file` 单次返回行数上限 |
| `AGENT_MAX_CODE_READS` | `4` | 代码工具共享调用预算 |

### GitHub 客户端（`modules/code/github-client.ts`）

- 接口（便于测试注入）：
  ```ts
  interface GitHubClient {
    resolveCommit(owner: string, repo: string, ref?: string): Promise<string>;
    downloadTarball(owner: string, repo: string, sha: string): Promise<{
      files: Map<string, Buffer>; skipped: Record<string, number>;
    }>;
  }
  ```
- `resolveCommit`：`GET {api}/repos/{owner}/{repo}/commits/{encodeURIComponent(ref ?? 'HEAD')}`，头 `Accept: application/vnd.github.sha`（返回纯 40 位 SHA）与可选 `Authorization: Bearer ${token}`；校验响应为 40 位十六进制。错误映射（见下）。
- `downloadTarball`：`GET {tarballBase}/{owner}/{repo}/tar.gz/{sha}` + 可选 auth；校验 `content-length` 与累计流字节 ≤ `CODE_MAX_TARBALL_BYTES`（超限中断）；`zlib.createGunzip()` → `tar-stream.extract()`；每个 entry：
  - `type !== 'file'` 跳过；剥离首段（`{owner}-{repo}-{sha}/`）；路径含 `..`/绝对/反斜杠归一后越界 → 跳过并计 `unsafe_path`；
  - 过滤与限额（`file-filter.ts`）：扩展名、排除规则、单文件大小、二进制（NUL / UTF-8 解码失败）、文件数、总字节；只保留受支持文件内容到 `Map`。
- 错误类型 `CodeSyncError`（`code`: `not_found | unauthorized | rate_limited | ref_not_found | too_large | network | upstream`），带安全文案 + 原始信息（仅日志）：
  - 404 / 403 无权限（无 token 时统一）→ “仓库不存在或无权访问”；
  - ref 不存在（422/404 on commits）→ “分支或提交不存在”；
  - 401/403 带 token（凭据无效/无权限）→ “GitHub 凭据无效或无权访问该仓库”；
  - 403/429 限流（`x-ratelimit-remaining: 0`）→ “GitHub 请求受限，请稍后重试”；
  - 5xx/网络/超时 → “GitHub 服务暂时不可用，请稍后重试”；
  - 超限 → “仓库超出大小或文件数量上限”。
  - 服务端日志记录 status/错误类型，不记录 token、Authorization 头、代码内容。

### 同步服务（`modules/code/sync-service.ts`）与队列

- 队列：`CODE_SYNC_QUEUE = 'code-repo-sync'`，`startPgBoss` 中 `createQueue(CODE_SYNC_QUEUE, { retryLimit: 2, retryDelay: 30, expireInSeconds: 1800 })`；`worker.ts` 增加第二个 `boss.work(CODE_SYNC_QUEUE, { batchSize: 1 }, ...)` 调用 `processCodeSyncJob`。
- 任务入口 `processCodeSyncJob(deps, { repositoryId, retryCount })`：
  1. 读取 repository + kb；不存在（已被删除）直接返回。
  2. 若状态非 `syncing`（首次/重试），条件更新为 `syncing`（`WHERE status IN ('pending','failed','ready')`，不抢占正在 `syncing` 且未超时的任务）。
  3. `resolveCommit` → `downloadTarball`。
  4. diff（见架构流程）→ 删除移除文件 → upsert 待处理文件（`status='processing'`，`rawContent`、`sizeBytes`、`lineCount`、`contentHash`、`storagePath`、`mimeType`、`sourceType='github'`、`uploadedBy=repo.createdBy`、`filename=path`）。
  5. 逐个解析+切分+符号/import；解析异常的文件直接写 `failed`（安全文案“该文件无法解析”）。
  6. 汇总成功文件的全部分片 `embedTexts`，单次 `embedder.embed` 批量嵌入。
  7. 对每个成功文件：`code-index-writer.replaceCodeFileIndex`（事务）；失败仅影响该文件。
  8. 删除移除文件（级联）；重算计数并更新 repository（`status='ready'`、`currentCommitSha`、`errorMessage=null`、`lastSyncedAt`、`fileCount`、`chunkCount`）+ `knowledge_bases.updatedAt`。
  9. 错误处理：可重试错误且 `retryCount < retryLimit` → 保持/标记 `pending` 并 rethrow；否则 repository `failed` + 安全文案 + 遗留 pending/processing 代码文件置 `failed`（安全文案），日志记录详细错误。所有路径幂等（重试重新 diff）。
- 触发接口（`POST /api/knowledge-bases/:kbId/sync`）：仅 `type='code'`（否则 400）；仓库状态为 `pending/syncing` → 409；否则更新 `status='pending', errorMessage=null` 并入队（singletonKey=repositoryId）；入队失败 → `failed` + 500 安全文案（沿用 documents 入队失败处理方式）。
- 「重新处理单个文档」与代码文件：代码文件不允许走 `POST /documents/:id/reprocess`（返回 400 “代码文件请通过同步更新”）；文档行为不变。

### 知识库与文档模块改动

- `knowledge-bases/service.ts`：`createKnowledgeBase` 接受 `type` 与 `code` 输入（事务内创建 KB + code_repositories + 入队同步）；列表/详情查询 join `code_repositories` 返回 `repository` 摘要；`deleteKnowledgeBase` 对代码库不清理上传目录（目录本就不存在，保持现状 `rm` 对不存在路径无害即可，或按类型跳过）。
- `documents/service.ts`：`createDocumentFromUpload` 先检查 KB 类型为 `document`，否则 400；`deleteDocument` 仅在 `sourceType='upload'` 时 `rm`；`listDocuments` 返回新增列；DTO 增加 `sourceType`、`lineCount`。
- `app.ts` / `worker.ts`：创建并注入 `GitHubClient`（`createGitHubClient(env)`），便于测试替换。

### API 变更总览（详见 `contracts/openapi.yaml`）

| 接口 | 变更 |
|---|---|
| `POST /api/knowledge-bases` | body 增加可选 `type`（默认 `document`）与 `code: { repoUrl, ref? }`（`type=code` 必填）；响应 `KnowledgeBase` 增加 `type`、`repository` |
| `GET /api/knowledge-bases` / `GET /:kbId` | 响应增加 `type`、`repository`（代码库为摘要，文档库为 null） |
| `POST /api/knowledge-bases/:kbId/sync` | 新增；202 `{ status: 'pending' }`；非代码库 400；同步中 409 |
| `POST /api/knowledge-bases/:kbId/documents` | 代码库返回 400 |
| `POST /api/documents/:documentId/reprocess` | 代码文件返回 400 |
| `GET /api/knowledge-bases/:kbId/documents`、`/documents/:id` | `DocumentDto` 增加 `sourceType`、`lineCount` |
| `POST /api/retrieval/search` | 每条结果增加 `sourceType`、`startLine`、`endLine`、`language`、`symbolName`、`symbolKind` |
| `POST /api/chat` / `GET /api/conversations/:id` | citations 增加 `startLine`、`endLine`；所选 KB 含代码文件时可用工具新增 `read_code_file`、`find_code_references` |

## Evaluation

- 新增 `eval/code-golden.jsonl`（≥15 条）：
  ```json
  {"id":"c01","kb":"<代码知识库名>","question":"createChatStream 在哪定义？","answerable":true,
   "answer_keywords":["apps/api/src/modules/chat/service.ts"],
   "expected_files":["apps/api/src/modules/chat/service.ts"],
   "expected_symbols":["createChatStream"],"cross_file":false}
  ```
  无答案题 `answerable:false`（至少 2 条）；跨文件题 `cross_file:true`（至少 3 条，需同时命中定义与使用文件，例如“citation 的 referencedIn 在哪里被调用”）。
- 扩展 `eval/run.ts`：当记录含 `expected_files` 时按代码口径统计：
  - `hitRate`：检索 topK 结果中存在 `documentName ∈ expected_files`；
  - `mrr`：首个预期文件排名；
  - `citationAccuracy`：回答实际 citations 中至少一条 `documentName ∈ expected_files` 且行号落在文件行数内；
  - `refusalRate`：无答案题满足拒答且无 citations；
  - `crossFilePassRate`：`cross_file` 题同时满足预期文件命中（检索或引用）且 answer 包含全部 `answer_keywords`；
  - 阈值：hit ≥ 0.85、citation ≥ 0.85、refusal ≥ 0.80；基线写入 `eval/code-baseline.json`（`pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline`）。
- 001 文档黄金集保持 `pnpm eval` 原命令与阈值；实现完成后重跑确认不回归。

## Risks & Mitigations

| 风险 | 缓解 |
|---|---|
| `tree-sitter-wasms` 包 wasm 路径/导出与预期不符 | T103 最先做 spike 验证并跑通最小解析测试；不可用则换官方 grammar wasm 或锁定版本；统一降级行窗口切分兜底 |
| 大仓库首次同步耗时长/超时 | 上限保护（默认 1000 文件/20MB/100MB tarball）；批量嵌入；延长 job expire（1800s）；状态与文件列表实时可见；失败可重试且幂等 |
| 嵌入 API 成本/限流 | 增量同步不重嵌入未变文件；分批嵌入由 provider 内部 32/批控制；限制仓库规模 |
| 同步任务重试后状态残留 | 重试从头 diff；遗留 pending/processing 文件按“失败重试”规则重处理；每文件事务写入 |
| GitHub API 限流 | 每次同步 2 个请求；tarball 走 codeload 不占 REST 配额；错误映射为安全提示 |
| 代码切分/检索效果不佳 | 代码黄金集量化；检索调试页排查；保留切换代码专用 embedding 的后续决策点 |
| 与 001 回归 | 新增列全部可空/带默认；文档黄金集 + 既有 80 测试作为回归门禁 |

## Complexity Tracking

无违反 Constitution 的复杂度。新增依赖（`tar-stream`、`web-tree-sitter`、`tree-sitter-wasms`）均为纯 JS/WASM 应用内库，不新增基础设施；`code_repositories`、`code_symbols`、`code_imports` 三张表与既有表的增量列见 `data-model.md`。
