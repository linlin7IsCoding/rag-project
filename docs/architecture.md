# 架构说明

团队内部 RAG 知识库问答系统的整体结构、核心流程与代码地图。规格与决策的唯一事实来源见 [spec.md](../specs/001-rag-mvp/spec.md)、[plan.md](../specs/001-rag-mvp/plan.md)、[data-model.md](../specs/001-rag-mvp/data-model.md)。

## 总览

```mermaid
flowchart LR
  subgraph Browser["浏览器 (React SPA)"]
    Web["apps/web<br/>Vite + React 19 + AI Elements<br/>TanStack Query / zustand"]
  end

  subgraph Server["Node.js (Fastify 5 + TypeScript)"]
    API["apps/api server<br/>REST + SSE 流式问答<br/>JWT 鉴权 / 限流 / 安全头"]
    Worker["apps/api worker<br/>pg-boss 消费 document-ingest / code-repo-sync"]
    Agent["LangChain v1 createAgent<br/>search_knowledge_base +<br/>read_code_file / find_code_references"]
  end

  subgraph External["外部服务"]
    DS["DeepSeek<br/>deepseek-chat"]
    SF["SiliconFlow<br/>BAAI/bge-m3 (1024 维)"]
    GH["GitHub<br/>commits API + codeload tarball"]
  end

  subgraph DB["PostgreSQL 17 + pgvector"]
    PG[("业务表 users / knowledge_bases / documents / chunks /<br/>code_repositories / code_symbols / code_imports /<br/>conversations / messages / citations<br/>+ HNSW + GIN + pg-boss 队列")]
  end

  Web -->|"/api (dev: Vite proxy<br/>prod: nginx 反代)"| API
  API --> PG
  API --> Agent --> DS
  Agent -->|检索工具| PG
  API -->|入队| PG
  Worker -->|取任务| PG
  Worker --> SF
  Worker -->|"tarball 快照（可选 GITHUB_TOKEN）"| GH
  API -->|查询向量化| SF
  Worker -->|原文件| Uploads["data/uploads<br/>(prod: rag_uploads 卷)"]
```

- **单进程入口两种角色**：`apps/api` 的 `server.ts`（HTTP API）与 `worker.ts`（文档入库 worker），共用同一镜像与代码，仅启动命令不同。
- **单一 PostgreSQL**：业务数据、pgvector 向量检索、`tsvector` 关键词检索与 pg-boss 后台队列都在一个数据库内，无需 Redis 等额外中间件。
- **无密钥外泄面**：前端只请求同源 `/api`，所有外部 API Key 仅在服务端 `.env` / 容器环境变量中使用。

## 文档入库流程

```mermaid
sequenceDiagram
  participant U as 用户
  participant API as API server
  participant Q as pg-boss (PG)
  participant W as Worker
  participant SF as SiliconFlow
  participant PG as PostgreSQL

  U->>API: POST /api/knowledge-bases/:kbId/documents (multipart)
  API->>API: 校验扩展名/MIME/魔数/大小；SHA-256 同库去重
  API->>API: 写入 data/uploads/{kbId}/{uuid}.{ext}
  API->>PG: 插入 documents (status=pending)
  API->>Q: 入队 document-ingest
  API-->>U: 202 + 文档记录
  Q->>W: 投递任务
  W->>PG: status=processing
  W->>W: 解析 (unpdf / mammoth) → 标题感知切分
  W->>SF: 批量嵌入 (BGE-M3, 1024 维)
  W->>PG: 事务内替换 chunks + tsvector + HNSW 向量
  W->>PG: status=ready / failed (可重试错误排队重试，永久错误直接 failed)
  U->>API: 轮询 GET /documents/:id 或列表
```

- 可重试错误（网络/5xx/429、超时）保留 `pending` 由 pg-boss 重试；永久错误（扫描件无文本、格式损坏、嵌入维度不符）直接 `failed` 并记录**对用户安全**的 `errorMessage`。
- 5 分钟巡检把僵死在 `processing` 的文档标记为 `failed`（处理超时，可重试）。
- 文件名只用于展示（`sanitizeFilename` 去路径与控制字符）；磁盘路径只由 `kbId` 与 `randomUUID()` 组成，不拼接用户输入。

## 代码知识库（002-code-kb）

代码知识库与文档知识库共用 `knowledge_bases`、`documents`（`source_type='github'`，`raw_content` 保存原始源码）、`chunks` 与 `citations`，新增 `code_repositories`（一库一仓库：地址/ref/当前 commit/状态/错误/计数/最近同步时间）、`code_symbols`（符号定义：名称/限定名/种类/行号/所在切片）与 `code_imports`（相对 import 解析结果）。

### 仓库同步流程（US1）

```mermaid
sequenceDiagram
  participant U as 浏览器
  participant API as API server
  participant Q as pg-boss (code-repo-sync)
  participant W as Worker
  participant GH as GitHub
  participant SF as SiliconFlow
  participant PG as PostgreSQL

  U->>API: POST /api/knowledge-bases {type:'code', name, code:{repoUrl, ref?}}
  API->>API: 校验仅 https://github.com/{owner}/{repo}；ref 合法；名称唯一
  API->>PG: 事务：插入 knowledge_bases(type=code) + code_repositories(status=pending)
  API->>Q: 入队 code-repo-sync（singletonKey=repositoryId）
  API-->>U: 201 KnowledgeBase（含 repository 摘要）
  loop 每 2 秒（仅 pending/syncing 时）
    U->>API: GET /knowledge-bases/:id + /documents
  end
  Q->>W: 投递任务
  W->>PG: 条件更新 status: pending|ready|failed → syncing
  W->>GH: GET /repos/{owner}/{repo}/commits/{ref|HEAD} (Accept: sha)
  GH-->>W: commitSha
  W->>GH: GET codeload /{owner}/{repo}/tar.gz/{sha}（流式 + 大小限额）
  W->>W: gunzip + tar-stream 解压；路径安全；扩展名/排除目录/二进制/大小/数量过滤
  W->>PG: 读取既有 documents(source_type=github) 的 content_hash/status
  W->>W: diff：hash 未变且 ready → 跳过（不重嵌入）；移除路径 → 删除；新增/变更/失败 → 处理
  W->>W: tree-sitter(WASM) 解析 → 按声明/方法/模块切块 + 符号 + import 解析
  W->>SF: 全部分片一次批量嵌入（BGE-M3，标题含文件/语言/符号）
  loop 每个成功文件
    W->>PG: 事务：替换 chunks（含 content_tsv）+ code_symbols + code_imports，文件置 ready
  end
  W->>PG: 重算计数，repository 置 ready + commit + 时间；失败可重试或置 failed（安全文案）
  U->>API: POST /knowledge-bases/:kbId/sync（202/400/409）→ 重新入队
```

- **状态与错误**：`CodeSyncError` 区分永久错误（不存在/无权限/ref 不存在/超限，直接 `failed`）与可重试错误（网络/上游 5xx/限流/嵌入 5xx，由 pg-boss 重试至 `retryLimit`）；用户可见 `errorMessage` 均为安全文案（如“仓库不存在或无权访问”），详细错误只进服务端日志。
- **代码切分**：TS/TSX/JS/JSX/Python 顶层 `function/class/interface/type/enum`、类方法/字段箭头函数独立成块，其余成员合并为类头块；超过 `CHUNK_MAX_TOKENS` 的声明按行窗口重叠拆分；无语法或不支持语言降级为行窗口（`symbol_kind='module'`）；解析异常的文件单独标记失败不影响其他文件。
- **关键词索引**：代码切片的 `content_tsv` 在 jieba 分词基础上加入标识符驼峰/下划线/数字拆分 token，并把标题路径与符号名并入索引，使 `HTTPError` 等标识符能命中对应方法/类切片。
- **限额与安全**：tarball 不落盘、流式解压，路径经规范化（拒绝绝对路径/`..`/控制字符），`GITHUB_TOKEN` 仅作为服务端 `Authorization` 头使用；仓库与单文件上限由 `CODE_MAX_*` 控制。

### 代码检索与跨文件问答（US2 / US3）

- **混合检索**：dense top20 + sparse top20（jieba ∪ 标识符分词）之外，代码知识库增加“符号名精确命中”信号——查询中的原始标识符（小写）与 `code_symbols.name / qualified_name` 精确匹配时，对应切片以 3× RRF 权重进入融合（k=60），解决测试文件/大文件在纯向量与词频上压过源码定义的问题；文档知识库无符号时行为与 001 完全一致。
- **元数据与引用**：`/api/retrieval/search` 结果增加 `sourceType/startLine/endLine/language/symbolName/symbolKind`；引用快照新增 `startLine/endLine`，对话流式 `data-citations`、历史会话接口与前端引用卡片均展示 `路径 · 第 x-y 行 · 符号`。
- **Agent 工具**：默认检索全部知识库（请求省略 `kbIds` 或传空数组时服务端解析全部知识库；显式传入时仅作用于指定知识库）；范围内存在 `ready` 的代码文件时，在 `search_knowledge_base` 之外注册 `read_code_file`（按行读取，超 `CODE_READ_MAX_LINES` 返回大纲或截断并提示续读，支持 `startLine/endLine/repository`，多库同路径返回候选）与 `find_code_references`（`code_symbols` 精确查定义 + 词边界正则查使用位置并附 ±2 行上下文）；两者共享 `AGENT_MAX_CODE_READS` 预算，覆盖到的切片沿用 `CitationRegistry` 注册，回答仍只下发/落库实际出现 `[n]` 的引用；系统提示追加 `CODE_AGENT_PROMPT`（路径:行号格式、跨文件先查引用/再读文件、不编造来源）。

```mermaid
sequenceDiagram
  participant U as 浏览器 (useChat)
  participant API as POST /api/chat
  participant A as LangChain Agent
  participant T as search_knowledge_base / read_code_file / find_code_references
  participant PG as PostgreSQL
  participant DS as DeepSeek

  U->>API: 问题（默认全部知识库，可选 kbIds）
  API->>PG: 解析检索范围并检查是否存在 ready 代码文件
  API->>A: search_knowledge_base（+ 代码库时追加两个代码工具与 CODE_AGENT_PROMPT）
  A->>DS: 推理
  DS->>A: tool_call: find_code_references(symbol) / read_code_file(path, startLine, endLine)
  A->>T: 仅查询解析后的知识库范围；共享调用预算；按需注册引用切片
  T->>PG: code_symbols / code_imports / chunks（正则查找 + 行号上下文）
  PG-->>T: 定义与使用位置 + 引用编号
  T-->>A: 带行号与可选引用 [n] 的结果
  A->>DS: 继续推理直至生成最终回答
  API-->>U: SSE（工具进度卡片 / text-delta / data-citations 含行号）
```

## 问答流程（US3 / US5）

```mermaid
sequenceDiagram
  participant U as 浏览器 (useChat)
  participant API as POST /api/chat
  participant A as LangChain Agent
  participant PG as PostgreSQL
  participant DS as DeepSeek

  U->>API: UIMessage[] + kbIds?（省略即全部知识库）+ conversationId
  API->>PG: 校验用户/会话，解析全部或指定知识库并检查 ready 文档
  API->>A: 历史窗口消息 + 系统提示
  A->>DS: 流式推理（必要时调用检索工具）
  A->>PG: 混合检索：dense top20 (HNSW) + sparse top20 (jieba/标识符→tsvector) + 代码符号精确命中 → RRF(k=60)
  A->>A: 注册切片为引用 [n]，回填工具结果
  DS-->>A: 文本增量
  API-->>U: SSE (text-delta / tool 进度 / data-citations / error)
  API->>PG: 落库 messages + 实际引用的 citations 快照 + token 用量
```

- **引用口径**：只下发/持久化回答文本中实际出现 `[n]` 的来源（`CitationRegistry.referencedIn`）；无引用则不下发 `data-citations`、不落库。
- **无答案处理**：系统提示要求资料为空/无关/不足时只回复固定句“未在知识库中找到相关内容”，不引用、不标 `[n]`；无引用时服务端还会剥离残留 `[n]`。
- **流式契约**：AI SDK UI Message Stream（`@ai-sdk/langchain` 适配 LangChain 事件）；`X-Conversation-Id` 响应头回传新建会话 id，供前端同步路由。
- **停止生成**：客户端断开触发 `AbortController` 中止上游 LLM 请求，已生成内容以 `interrupted` 状态落库。

## 检索调试与质量回归（US5）

- `POST /api/retrieval/search` 暴露混合检索明细（切片原文、文档名、页码/标题路径、`denseRank` / `sparseRank` / `rrfScore`），前端 `/retrieval` 页面可视化。
- `eval/golden.jsonl`（33 有答案 + 6 无答案，文档口径）与 `eval/code-golden.jsonl`（13 单文件 + 4 跨文件 + 3 无答案，代码口径）由 `eval/run.ts` 统一评测：调用真实检索与聊天接口计算 hit rate@K / 文件命中率、MRR、引用准确率（代码口径额外校验行号落在文件真实行数内）、无答案拒答率与跨文件题通过率（预期文件命中且回答包含全部关键词），分别与 `eval/baseline.json` / `eval/code-baseline.json` 比较；阈值（文档 SC-003/SC-004、代码 SC-C03）不达标退出码非 0。

## 代码地图

```
apps/api/src/
  server.ts / worker.ts        两个进程入口
  app.ts                       Fastify 组装、错误映射、限流/安全头/CORS
  config/env.ts                Zod 环境变量校验（启动即失败）
  db/                          连接、schema、迁移入口、种子管理员
  plugins/                     auth(JWT)、db、embedder、jobs(pg-boss)
  modules/
    auth/ users/               登录、/auth/me、用户管理
    knowledge-bases/           知识库 CRUD（文档/代码类型）与聚合计数、仓库摘要
    documents/                 上传、下载、删除、重试/重处理（代码库禁用上传与逐文件重处理）
    ingestion/                 parser / chunker / embedder / index-writer / queue / service
    code/                      repo-url / github-client / file-filter / code-tsv / tree-sitter / code-chunker / import-resolver / code-index-writer / sync-service
    retrieval/                 dense / sparse / symbol 精确命中 / rrf / service / routes
    chat/                      prompt / citation-registry / retrieval-tool / code-tools / model / service / routes
    conversations/             会话列表、详情、重命名、删除
    system/                    /api/health
apps/web/src/
  main.tsx / App.tsx           入口、ErrorBoundary、路由与守卫
  components/                  AppLayout、brand-mark、error-boundary、ui/*（shadcn）、ai-elements/*
  routes/                      LoginPage、kb/*、chat/*、retrieval/*、admin/*
  lib/                         api.ts（fetch 封装）、chat.ts（UIMessage 转换）、types.ts
  stores/                      zustand auth store
eval/                          golden.jsonl / baseline.json / code-golden.jsonl / code-baseline.json / run.ts
specs/001-rag-mvp/             文档知识库 MVP：spec / plan / tasks / contracts / data-model / research / quickstart
specs/002-code-kb/             代码知识库：spec / plan / tasks / contracts / data-model / research
docs/                          本文件、验收记录
```

## 关键设计决策（详见 research.md 与 plan.md）

- 生成与向量化分别使用 DeepSeek 与 SiliconFlow `BAAI/bge-m3`（1024 维），维度由 `EMBEDDING_DIM` 校验且与 `chunks.embedding vector(1024)` 一致。
- 混合检索 RRF 融合（默认 k=60，dense/sparse 各 top20，最终 top6），中文关键词检索先用 jieba 分词再写 `simple` 配置的 tsvector。
- Agent 由 LangChain v1 `createAgent` 驱动，检索封装为工具，最多调用 `AGENT_MAX_SEARCH_CALLS` 次（默认 2）。
- 代码知识库采用 GitHub tarball 快照 + 内容哈希增量（不落盘、不依赖 git 二进制），语法解析使用 `web-tree-sitter@0.20.8` + `tree-sitter-wasms`，解析失败自动降级行窗口切分；一知识库绑定一个仓库。
- 代码检索复用 BGE-M3 向量与同一 RRF 混合检索，仅增加标识符感知分词与符号名精确命中信号；代码专用嵌入模型留待后续基于黄金集结果评估。
- 测试默认使用 Fake Embedding / Fake LLM / 注入假 GitHub client，不访问外部网络；接口契约见 [openapi.yaml](../specs/001-rag-mvp/contracts/openapi.yaml)。
