# Implementation Plan: RAG 知识库问答系统 MVP

**Branch**: `001-rag-mvp` | **Date**: 2026-12-30 | **Spec**: [spec.md](./spec.md)
**Input**: Feature specification from `/specs/001-rag-mvp/spec.md`

## Summary

构建一个团队内部 RAG 知识库问答系统。后端为 Node.js + TypeScript 的 Fastify 单体服务，前端为 React SPA（Vite + TypeScript）。以**单一 PostgreSQL（pgvector 扩展）**同时承载：业务数据、向量检索、全文检索与后台任务队列（pg-boss），不引入 Redis 等额外中间件。文档入库管线为：上传 → 解析（`unpdf` / `mammoth`）→ 结构感知切分 → SiliconFlow `BAAI/bge-m3` 向量化（1024 维）+ jieba 分词构建全文索引 → 写入 pgvector。问答管线为：**LangChain.js v1（`createAgent`，底层 LangGraph）驱动 agent**，把“混合检索（稠密 HNSW + 关键词 tsvector + RRF 融合）”封装为检索工具 `search_knowledge_base`，由 agent 自主调用一次或多次并生成回答 → 通过 `@ai-sdk/langchain` 适配器转为 AI SDK UI Message Stream → AI Elements 前端渲染流式回答、检索进度、`[n]` 引用与来源面板。

## Technical Context

**Language/Version**: TypeScript 5.x（`strict: true`）, Node.js 24 LTS, ESM

**Primary Dependencies（后端 `apps/api`）**:
- Web：`fastify` 5 + `@fastify/cors`、`@fastify/jwt`、`@fastify/multipart`、`@fastify/rate-limit`、`@fastify/helmet`、`fastify-type-provider-zod`
- 校验/配置：`zod`、`dotenv`
- 数据：`drizzle-orm`、`drizzle-kit`、`postgres`（postgres.js 驱动）
- 任务队列：`pg-boss`（Postgres 内队列）
- 解析：`unpdf`（PDF 按页取文本）、`mammoth`（DOCX → HTML，保留标题层级）、`@node-rs/jieba`（中文分词）
- Agent / AI：`langchain`（v1：`createAgent`、`tool`）、`@langchain/core`、`@langchain/langgraph`、`@langchain/deepseek`（`ChatDeepSeek`，默认 baseURL `https://api.deepseek.com`）；嵌入不引入额外 SDK，直接 `fetch` 调用 SiliconFlow 兼容 OpenAI 的 `/embeddings` 接口
- 流式适配：`@ai-sdk/langchain`（`toUIMessageStream` 把 LangChain/LangGraph 流转换为 AI SDK UI Message Stream；`toBaseMessages` 把前端 UIMessage 历史转为 LangChain 消息）
- 其他：`@node-rs/argon2`、`p-limit`、`file-type`（文件魔数校验）

**Frontend Dependencies（`apps/web`）**:
- `react` + `vite` + `typescript`
- `@ai-sdk/react`（`useChat`）+ AI Elements 组件（`conversation`、`message`、`prompt-input`、`response`、`sources`、`inline-citation`、`tool`、`task`、`loader` 等）
- `tailwindcss` + `shadcn/ui`、`react-router`、`@tanstack/react-query`、`zustand`、`sonner`

**Storage**:
- PostgreSQL 17 + pgvector（镜像 `pgvector/pgvector:pg17`），数据卷持久化
- 本地磁盘 `data/uploads/<kbId>/<documentId>.<ext>` 存原文件

**External APIs**:
- DeepSeek：`https://api.deepseek.com`（OpenAI 兼容），默认模型 `deepseek-chat`
- SiliconFlow Embeddings：`https://api.siliconflow.cn/v1/embeddings`，模型 `BAAI/bge-m3`，1024 维

**Testing**: `vitest`（单元 + 集成），Fastify `app.inject()` 做 API 测试；集成测试连接 docker compose 中的测试库；嵌入注入 Fake EmbeddingProvider，LLM 使用 `@langchain/core/utils/testing` 的脚本化 Fake ChatModel（可编排“先调用检索工具、再输出最终回答”），不发真实网络请求

**Target Platform**: 开发：macOS / Linux + Docker；生产：单机 Docker Compose，无 GPU

**Project Type**: pnpm workspace monorepo（`apps/api`、`apps/web`）

**Performance Goals**: 见 spec NFR-001（上传 P95 ≤ 2s；检索 P95 ≤ 500ms；首 token P95 ≤ 5s）

**Constraints**: 单一 PostgreSQL；无 Redis / 独立向量库；无 GPU；文本型 PDF + DOCX

**Scale/Scope**: < 20 用户；文档百级；切片 < 5 万；单实例部署

## Constitution Check

*GATE: 实现前与 Phase 0 研究后均通过。*

| 原则 | 检查项 | 结论 |
|---|---|---|
| I. 规格先行 | 本 plan 对应 `spec.md` 全部 FR/SC；tasks 逐条映射 | PASS |
| II. 契约先行与类型安全 | `contracts/openapi.yaml` 先定义；Zod 校验全部输入与环境变量；Drizzle 迁移管理表结构 | PASS |
| III. 最小组件面 | 仅 Postgres 一个基础组件；pg-boss、pgvector、全文检索均在其内；无 Redis；LangChain 与 AI SDK 均为应用内库，不是基础设施组件 | PASS |
| IV. 可验证的 RAG 质量 | 检索调试接口 + `eval/` 黄金集回归；引用快照持久化；无 ready 文档不调用模型、无引用时剥离 `[n]` 标记 | PASS |
| V. 安全与最小权限 | 密钥仅服务端；Argon2；上传校验；会话按用户隔离；admin 守卫；限流 | PASS |
| VI. 测试与质量门禁 | 每个用户故事含自动化测试任务；lint/typecheck/test 门禁写入任务 | PASS |

无违反宪法的复杂度（Complexity Tracking 为空）。

**实现完成复核（T055）**：Phase 8 新增生产 Docker 部署（`apps/api/Dockerfile`、`apps/web/Dockerfile`、`nginx.conf`、prod profile）、全局 ErrorBoundary 与安全/体验复查，未引入新的基础组件；六项原则均保持 PASS。实现细节见 [docs/architecture.md](../../docs/architecture.md) 与 [docs/acceptance.md](../../docs/acceptance.md)。

## Project Structure

### Documentation (this feature)

```text
.specify/memory/constitution.md            # 项目宪法
specs/001-rag-mvp/
├── spec.md                                # 需求规格（已创建）
├── plan.md                                # 本文件
├── research.md                            # 技术决策记录（ADR）
├── data-model.md                          # 数据模型与索引
├── quickstart.md                          # 环境变量、启动与验证步骤
├── contracts/openapi.yaml                 # API 契约（前后端共同依据）
├── checklists/requirements.md             # 规格质量检查单
└── tasks.md                               # 任务拆解
```

### Source Code (repository root)

```text
rag-project/
├── package.json                 # pnpm workspace 根，脚本: dev / build / test / lint / typecheck / db:*
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .env.example
├── docker-compose.yml           # db(pgvector) + 生产模式 api/web（profile: prod）
├── apps/
│   ├── api/
│   │   ├── package.json
│   │   ├── drizzle.config.ts
│   │   ├── drizzle/                        # 迁移 SQL（含 vector 扩展、HNSW/GIN 索引）
│   │   ├── src/
│   │   │   ├── server.ts                   # 入口：加载配置、建 app、监听
│   │   │   ├── worker.ts                   # 独立 worker 入口：pg-boss 消费入库任务
│   │   │   ├── app.ts                      # 建 Fastify 实例、注册插件与路由
│   │   │   ├── config/env.ts               # Zod 校验的环境配置
│   │   │   ├── plugins/                    # db / auth / jobs / error-handler
│   │   │   ├── db/
│   │   │   │   ├── schema.ts               # Drizzle 表定义 + 关系
│   │   │   │   ├── client.ts               # postgres.js + drizzle 实例
│   │   │   │   └── seed-admin.ts           # 初始化管理员脚本
│   │   │   ├── modules/
│   │   │   │   ├── auth/                   # 登录、/me、JWT 守卫
│   │   │   │   ├── users/                  # 管理员用户管理
│   │   │   │   ├── knowledge-bases/        # 知识库 CRUD
│   │   │   │   ├── documents/              # 上传、列表、删除、重处理、下载
│   │   │   │   ├── ingestion/              # parser / chunker / embedder / jieba / worker handler
│   │   │   │   ├── retrieval/              # 混合检索 SQL、RRF、检索服务
│   │   │   │   ├── chat/                   # 提示词构建、流式接口、引用落库
│   │   │   │   └── conversations/          # 会话 CRUD
│   │   │   └── lib/                        # errors.ts、storage.ts、token-estimate.ts、logger.ts
│   │   └── tests/                          # 单元 + 集成测试（vitest）
│   └── web/
│       ├── package.json
│       ├── vite.config.ts                  # dev 代理 /api → localhost:3000
│       ├── index.html
│       └── src/
│           ├── main.tsx / App.tsx / router.tsx
│           ├── lib/                        # api.ts(fetch 封装)、sse/流处理、auth store、query client
│           ├── components/
│           │   ├── ui/                     # shadcn/ui 生成组件
│           │   └── ai-elements/            # AI Elements 组件（对话、消息、输入、Response、Sources…）
│           ├── routes/
│           │   ├── login/
│           │   ├── kb/                     # 知识库列表 + 详情（文档管理）
│           │   ├── chat/                   # 对话页 + 会话侧栏
│           │   ├── admin/users/            # 用户管理
│           │   └── retrieval/              # 检索调试
│           └── stores/                     # zustand（auth、chat 状态）
├── eval/
│   ├── golden.jsonl                        # 黄金问答集（≥30 题 + ≥5 题无答案）
│   ├── run.ts                              # 评测脚本：hit rate@K、MRR、引用准确率、拒答率
│   └── baseline.json                       # 最近一次记录的基线
├── data/uploads/                           # 运行时上传目录（gitignore）
└── README.md
```

**Structure Decision**: pnpm workspace 单体仓库，前后端同语言（TypeScript）可共享 OpenAPI 生成的类型或 Zod schema；后端按业务模块（modules/*）组织，每个模块内聚 route/service/repository，便于按 spec 的用户故事并行推进。

## Architecture & Data Flows

### 入库流程（US2）

```text
POST /api/knowledge-bases/:kbId/documents (multipart)
  → 校验扩展名/MIME/魔数/大小 → 计算 SHA-256 → 同库查重(409)
  → 存原文件 data/uploads/<kbId>/<docId>.<ext>
  → INSERT documents(status=pending)
  → pg-boss.send('document-ingest', { documentId })   (singletonKey=documentId)
  → 202 返回 Document

worker (pg-boss: document-ingest)
  → 文档仍存在且非 ready 才继续 → UPDATE status=processing
  → 读取文件 → parse（PDF: 逐页文本；DOCX: 标题路径 + 段落）
  → 无文本 → failed("未提取到文本")
  → chunk（结构感知 + 长度控制 + 标题前缀）
  → embed（SiliconFlow bge-m3，batch 32，并发 2，重试 3 次）
  → jieba 分词 → 事务内：DELETE 旧 chunks → INSERT chunks(含 embedding、content_tsv)
                 → UPDATE documents(status=ready, chunk_count, page_count, processed_at)
  → 任一步抛出 → 重试（pg-boss retryLimit=2）→ 最终 failed(error_message)
```

### 问答流程（US3）

```text
POST /api/chat  (AI SDK UIMessage[] + kbIds + conversationId?，Authorization: Bearer)
  → 取最后一条用户问题文本（空/超 2000 字 → 400）
  → 解析或创建 conversation（新会话标题=问题截断 30 字，响应头 X-Conversation-Id）
  → 所选知识库无 ready 文档 → 直接流式返回固定提示，不构建 agent
  → 构造本轮 Agent（LangChain v1 createAgent）
       model: ChatDeepSeek（@langchain/deepseek，env 配置模型名）
       systemPrompt: 必须先检索再回答；仅依据检索结果；用 [n] 引用；不足则明确未找到；同语言回答
       tools: [ search_knowledge_base(query) ]   ← 闭包注入 kbIds 与 CitationRegistry
       上限: 最多 2 次检索调用（工具内计数）/ 8 个执行步骤（recursionLimit）
       messages: toBaseMessages(最近 HISTORY_WINDOW 条历史 + 当前问题)
  → 每次工具调用：
       hybridSearch({ query, kbIds, topK=6 })   （稠密 top20 + 关键词 top20 + RRF）
       命中切片经 CitationRegistry 去重并按首次出现顺序分配全局编号 [n]
       返回给模型：编号 + 来源行 + 正文；同时累积 citations 快照
       工具开始/结束事件 → 流式进度（AI Elements Tool/Task 显示“正在检索：…”）
  → 流转换：agent.streamEvents({ messages }, { version: 'v2', signal, recursionLimit })
            → toUIMessageStream(...) → UI Message Stream 响应
  → 引用下发：流末尾发出 data-citations 自定义数据部分（citations 快照）；持久化以 DB 为准
  → 流结束：持久化助手消息 + citations 快照 + usage；更新 conversation.updated_at
  → 无引用但文本含 [n] → 服务端剥离该标记（FR-044）
  → 客户端断开（signal）→ 中止 agent/上游请求，已生成内容以 interrupted 状态保存
```

> 混合检索内部（被检索工具调用）：`embed(query)` → 稠密 top20（cosine，HNSW，`kb_id IN … AND d.status='ready'`）；`jieba(query)` → 关键词 top20（`content_tsv @@ plainto_tsquery('simple', …)`）；RRF(k=60) 取 topK=6。

### 检索 SQL 形态（示意，最终以 drizzle `sql` 模板实现）

```sql
WITH dense AS (
  SELECT c.id, ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1) AS rk
  FROM chunks c JOIN documents d ON d.id = c.document_id
  WHERE c.kb_id = ANY($2) AND d.status = 'ready'
  ORDER BY c.embedding <=> $1 LIMIT 20
), sparse AS (
  SELECT c.id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(c.content_tsv, q) DESC) AS rk
  FROM chunks c JOIN documents d ON d.id = c.document_id,
       plainto_tsquery('simple', $3) q
  WHERE c.kb_id = ANY($2) AND d.status = 'ready' AND c.content_tsv @@ q
  ORDER BY ts_rank_cd(c.content_tsv, q) DESC LIMIT 20
)
SELECT id, COALESCE(1.0/(60+dense.rk),0) + COALESCE(1.0/(60+sparse.rk),0) AS rrf, dense.rk, sparse.rk
FROM dense FULL OUTER JOIN sparse USING (id)
ORDER BY rrf DESC LIMIT $4;
```

## Backend Design Details

### 约定

- 路由前缀 `/api`；请求 ID 回传响应头 `X-Request-Id`；日志 pino 自动 redact `Authorization`、`password`、`apiKey`。
- 统一错误响应：`{ error: { code: string, message: string, details?: unknown } }`；`code` 为稳定枚举（如 `VALIDATION_ERROR`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`PAYLOAD_TOO_LARGE`、`INGEST_FAILED`、`UPSTREAM_ERROR`）。
- 分页：MVP 数据量小，列表接口直接返回数组，不做分页。

### 鉴权（US1）

- `POST /api/auth/login`：Zod 校验 → 按 email 查用户 → `@node-rs/argon2` 的 `verify` → 签 JWT（HS256，payload `{ sub, role }`，`expiresIn` 默认 7d）→ 返回 `{ accessToken, user }`。邮箱不存在与密码错误返回同一个 401。`@fastify/rate-limit` 仅作用于登录路由（10/min/IP）。
- 认证插件：`request.jwtVerify()` 后按 `sub` 查库校验 `is_active`，停用用户即使 token 未过期也被拒绝（FR-005）。
- `requireAdmin` preHandler：`request.user.role !== 'admin'` → 403。
- 初始化：`pnpm --filter api db:seed-admin` 用 `ADMIN_EMAIL`/`ADMIN_PASSWORD` 创建或升级管理员（幂等）。

### 入库（US2）

- **解析**：`unpdf` 的 `extractText(pdf, { mergePages: false })` 得到每页文本数组 → 过滤空页，若全部为空则失败“未提取到文本”。`mammoth.convertToHtml` 后用轻量 HTML 解析（`htmlparser2`）遍历 `h1–h6` 维护标题路径栈，段落归入当前路径；产出统一的 `ParsedBlock[] { text, page?, headingPath }`。
- **切分**：先按 headingPath 变化分段；段内按句子/换行递归切分到 ≤ 800 token，目标 500，相邻重叠 80；每块正文前缀 `【标题路径】\n`（若存在）；单句超长时按硬切 + 重叠兜底。token 估算函数集中在 `lib/token-estimate.ts`，便于测试与以后替换为真实 tokenizer。
- **嵌入**：`EmbeddingProvider` 接口（`embed(texts: string[]): Promise<number[][]>`）；生产实现（`SiliconFlowEmbeddingProvider`）直接 `fetch` 调用 `{EMBEDDING_BASE_URL}/embeddings`（`model: env.EMBEDDING_MODEL`、`encoding_format: 'float'`，校验返回条数与 1024 维），外层 batch 32、并发 2、失败指数退避 400ms/800ms/1600ms 最多 3 次、结果 L2 归一化；`EMBEDDING_PROVIDER=fake` 时注入确定性 Fake 实现。
- **全文索引**：`content_tsv = to_tsvector('simple', jiebaSegment(content))` 在应用侧生成并随 INSERT 写入（`@node-rs/jieba`，词典需用 `@node-rs/jieba/dict.js` 显式加载，ESM 下 `dict` 子路径无扩展名会解析失败；不建自定义字典；查询端同一函数分词）。
- **任务**：pg-boss（v12 API：`boss.send('document-ingest', data, { singletonKey: documentId })`，队列选项 `retryLimit: 2、retryDelay: 30、expireInSeconds: 600`）。worker 独立进程 `pnpm --filter @rag/api dev:worker`（生产 `start:worker`）；根目录 `pnpm dev` 并行起 API + worker + web。幂等与防残留：写入前再次确认 document 存在且未删除；重处理在单事务内 DELETE+INSERT。处理中删除文档时，worker 事务前检查不到记录即跳过。
- **超时巡检**：worker 内每 5 分钟扫描 `status='processing' AND updated_at < now() - interval '10 minutes'` → 标 failed（"处理超时"），用户可重试。
- **存储**：`data/uploads/<kbId>/<documentId>.<ext>`；删除文档/知识库时同步删除文件，文件清理失败只记日志不回滚数据库。

### 检索（US3 / US5）

- `retrieval/search.ts`：`hybridSearch({ query, kbIds, topK })` 返回 `{ chunkId, documentId, documentName, page, headingPath, content, denseRank, sparseRank, rrfScore }[]`。查询向量与关键词两项并行执行后合并（或单条 SQL CTE，见上）。`kbIds` 为空抛 400。
- 可配置：`RETRIEVAL_DENSE_TOP=20`、`RETRIEVAL_SPARSE_TOP=20`、`RETRIEVAL_TOP_K=6`（上限 10）、`RRF_K=60`。
- 预留扩展点：`rerank()` 接口默认恒等实现，后续可接 SiliconFlow `bge-reranker-v2-m3`。

### 问答（US3 / US4）— LangChain.js Agent

- **模型**：`new ChatDeepSeek({ model: env.DEEPSEEK_MODEL, apiKey: env.DEEPSEEK_API_KEY, configuration: { baseURL: env.DEEPSEEK_BASE_URL } })`（`@langchain/deepseek` 默认 baseURL 即 `https://api.deepseek.com`）。模型名通过 env 配置，以 DeepSeek `GET /v1/models` 实际可用为准。
- **Agent**：`createAgent({ model, tools: [retrievalTool], systemPrompt, middleware })`（`langchain` v1，底层 LangGraph；`createAgent` 是 v1 取代旧 `AgentExecutor`/`createReactAgent` 的入口）。
- **检索工具**（`modules/chat/retrieval-tool.ts`）：用 LangChain `tool()` 定义 `search_knowledge_base({ query: string })`，工厂函数按请求创建，闭包持有 `kbIds` 与 `CitationRegistry`：
  - 调用 `hybridSearch()`；命中切片按 `chunkId` 去重，首次出现时分配下一个全局编号 `[n]`，记录快照（文档名、页码/标题路径、片段、分数、rank）。
  - 返回给模型的文本：`[n] 来源：《文件名》第 3 页 / 第 2 章 > 2.1 节\n<切片原文>`；空命中返回固定文案“未检索到相关内容”。
  - 工具内计数，最多 `AGENT_MAX_SEARCH_CALLS=2` 次有效调用，超出时返回“检索次数已达上限，请基于已有资料回答或说明未找到”（不依赖模型自觉）。
- **系统提示**（`modules/chat/prompt.ts`）如下；**消息历史**：`toBaseMessages(uiMessages.slice(-HISTORY_WINDOW))`（`@ai-sdk/langchain`）转为 LangChain 消息，随 `agent.streamEvents({ messages }, ...)` 传入；不引入 LangGraph checkpointer，历史以本系统数据库为准（避免双份状态）。

```text
你是团队知识库助手。回答知识性问题前，必须先调用 search_knowledge_base 工具检索；只能依据工具返回的资料回答。
规则：
1. 每个事实后标注工具返回的编号，如 [1]、[2]；只使用工具实际返回过的编号，不要自行编造编号。
2. 工具返回空结果或资料不足以回答时，直接说明“未在所选知识库中找到相关内容”，不要编造。
3. 使用与用户相同的语言回答；不需要复述工具返回的“来源”行。
```

- **流式与桥接**：`agent.streamEvents(input, { version: 'v2', signal, recursionLimit: env.AGENT_RECURSION_LIMIT })` → `toUIMessageStream(events)`（`@ai-sdk/langchain` v3，自动识别 streamEvents v2，输出文本增量、工具调用/工具结果部分）→ `createUIMessageStreamResponse({ stream })`。若适配器对自定义 data 部分支持不完整，则以 TransformStream 在输出流末尾追加 `data-citations` 部分兜底。
- **引用下发与落库**：流末尾发出一条 `data-citations` 自定义数据部分 `{ citations: Citation[] }`，前端 Sources/InlineCitation 读取；`citations` 同时持久化到 `citations` 表（rank 为全局编号 1..N，`score=rrfScore`，快照 `document_name/page/heading_path/snippet(≤300字)`，`chunk_id` 外键 `ON DELETE SET NULL`）。仅包含回答文本中实际出现 `[n]` 的切片（`CitationRegistry.referencedIn(text)`），未引用任何编号时不下发也不落库。
- **无 ready 文档兜底（FR-044）**：不构建 agent，用 `createUIMessageStream` 写入一条固定文本的助手消息并正常结束流；同样持久化该消息（无 citations）。检索工具返回空时由系统提示约束模型输出固定“未找到”文案；`CitationRegistry` 为空或回答未引用任何编号时不发 `data-citations`，并剥离最终文本中的 `[n]` 标记（保证无答案问题不产生引用）。
- **持久化**：流结束后写入助手消息（内容、状态 `completed|interrupted|failed`、模型名、token 用量取自 LangChain `usage_metadata`）、citations 快照与 `conversation.updated_at`。
- **会话**：首次不带 `conversationId` 时创建会话并写响应头 `X-Conversation-Id`（前端在自定义 `fetch` 中读取并写入路由状态）；续聊校验归属（非本人 404）。
- **错误与中断**：`signal` 绑定请求中断并传给 `streamEvents`；错误映射为流内 error 部分；流结束根据是否 aborted 写 `completed | interrupted | failed`。
- **前端传输**：`useChat` + `DefaultChatTransport({ api: '/api/chat' })`；`kbIds` 与 `conversationId` 随请求体附带（历史消息只保留 `text` 部分）；`Authorization` 由自定义 `fetch` 注入并在响应头读取 `X-Conversation-Id`；前端无需感知后端使用 LangChain。
- **实现备注（US3 落地时的偏差与细节）**：
  - `@ai-sdk/langchain` 的 `toUIMessageStream` 在 `streamEvents` v2 模式下不为工具调用下发入参（`on_tool_start` 的 `data.input` 被忽略），也不输出 `tool-input-available`；服务端在 `on_tool_start` 事件中按 `run_id` 记录入参，并在流转换时对 `tool-input-start` 之后补发 `tool-input-available`，供前端展示检索词。
  - `on_tool_end` 的 `output` 是序列化后的 LangChain `ToolMessage`（`{ kwargs: { content } }`），流转换时归一化为字符串。
  - `chat` 模块拆分为 `service.ts`（`createChatStream`，可脱离 HTTP 做中断等测试）+ `routes.ts`（Fastify hijack + `pipeUIMessageStreamToResponse`）；`buildApp` 支持 `chatModel` 工厂覆盖用于测试。
  - Fake 模型 `ScriptedFakeChatModel`（`LLM_PROVIDER=fake`）：默认“先调用检索工具再依据工具结果作答”，支持脚本步骤（工具调用 / 文本分片 / 抛错）与 `onInvocation` 钩子；实现 `_streamResponseChunks` + `bindTools` 以走通 LangGraph 流式工具调用。
  - 无引用时按流式增量剥离 `[n]`（带跨分片残留缓冲 `CitationStripper`），避免标记被拆到两个 delta 时漏删。
  - AI Elements 已迁移到 shadcn 注册表（`@ai-elements/*`）：旧组件 `Response` 合并为 `message.tsx` 的 `MessageResponse`（Streamdown，支持 `components.p/li` 覆盖以渲染行内引用），`Loader` 不在新注册表中，改用 `ui/spinner`；新增安装 `conversation/message/prompt-input/tool/task/sources/inline-citation/reasoning/code-block/shimmer` 及对应 shadcn 组件。

## Frontend Design Details

### 路由与页面

| 路由 | 页面 | 关键点 |
|---|---|---|
| `/login` | 登录 | 表单 + 错误提示；成功后存 token、跳转 `/chat` |
| `/chat` `/chat/:conversationId` | 对话 | 知识库多选器；`useChat` + AI Elements `Conversation`/`Message`/`Response`/`PromptInput`/`Tool`/`Task`（检索进度）；`Sources` + `InlineCitation` 引用展示与来源抽屉；停止生成；会话侧栏（新建/历史/重命名/删除） |
| `/kb` | 知识库列表 | 卡片列表、新建/重命名/删除弹窗；显示文档数与 ready 数 |
| `/kb/:kbId` | 文档管理 | 拖拽/选择上传（pdf、docx）；文档表格含状态徽章；`useQuery` 在存在 pending/processing 时每 2s 轮询；失败原因、重试、重新处理、删除、下载 |
| `/admin/users` | 用户管理（admin） | 用户列表、创建、停用/启用、重置密码、改角色；非 admin 路由守卫跳转 |
| `/retrieval` | 检索调试 | 输入查询 + 选知识库 → 结果卡片显示三路排名与分数 |

### 状态与接口

- `lib/api.ts`：`fetch` 封装，自动附带 `Authorization: Bearer`，401 时清 token 并跳 `/login`；错误统一解析 `{ error: { code, message } }` 并以 toast 展示。
- 认证：`zustand` 持久化 token + user；`ProtectedRoute` 守卫。
- 对话：AI Elements 的对话组件挂载在 `routes/chat`；消息、流式状态由 `useChat` 管理；工具调用部分（`tool-*`）用 AI Elements `Tool`/`Task` 组件渲染为“正在检索知识库：{query} / 命中 N 条”；引用来自流中的 `data-citations` 部分；持久化历史通过 `GET /api/conversations/:id` 加载后经 `useChat().setMessages` 注入（把 DB citations 转成同样的 `data-citations` 消息部分，保证刷新后引用样式一致）。
- 会话历史（US4 落地）：`modules/conversations/{dto,service,routes}.ts` 提供列表/详情/重命名/删除，全部按 `userId` 过滤、非本人 404；重命名不改变 `updatedAt`（保持最近对话排序）；`ChatSidebar` 复用 `['conversations']` 查询并内嵌重命名对话框与删除确认框，同时提供移动端“历史”下拉；`/chat/:conversationId?` 为可选参数路由，路由变化时重置消息并加载详情，新建会话拿到 `X-Conversation-Id` 后 `navigate(..., { replace: true })` 同步地址栏；流结束后失效列表与详情缓存。
- 流式样式细节：`Response` 组件渲染 Markdown 与代码块；生成中显示 `Loader`；失败消息显示重试按钮。

### 评测与检索调试（US5 落地）

- `eval/golden.jsonl`：39 题（33 有答案 + 6 无答案），基于知识库「测试文档」中的《具体需求文档.pdf》（25 页，每页 1 切片）；有答案题含 `answer_keywords` 与 `expected_sources`（文档名 + 页码）。
- `eval/run.ts`（根脚本 `pnpm eval`，用 Node 原生 TS 类型剥离直接运行，无额外依赖）：读取 `.env`/CLI 参数登录 → 按 kb 名解析知识库 → 每题调用 `/api/retrieval/search` 计算 hit rate@K / MRR，调用 `/api/chat` 解析 SSE 计算引用准确率（引用含期望来源）与无答案拒答率（明确未找到且 citations 为空；结束后删除临时会话）→ 与 `eval/baseline.json` 对比并输出报告；`--update-baseline` 写入基线，`--no-chat` 仅检索，`--limit`/`--only` 抽样，SC-003/SC-004 不达标时非零退出。
- 质量修复（评测驱动）：citations 只下发/持久化回答实际标注 `[n]` 的切片（`CitationRegistry.referencedIn`），并收紧系统提示——工具返回空结果或资料与问题无关/不足时只回复固定“未找到”文案、不补充解释、不引用任何资料、不标注 `[n]`；首轮评测无答案拒答率 33.3%，调整后全部明确拒答且无引用。
- 前端 `/retrieval`：查询框（⌘/Ctrl+Enter 提交）、复用 `KbMultiSelect`、TopK 选择、结果卡片展示序号、文档名、页码/标题路径、原文、`denseRank`、`sparseRank`、`rrfScore`；未选知识库或空查询在前端提示，API 返回 400。

## Configuration（环境变量）

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | API 端口 | `3000` |
| `DATABASE_URL` | Postgres 连接串 | `postgres://rag:rag@localhost:5432/rag` |
| `JWT_SECRET` / `JWT_EXPIRES_IN` | 签名密钥 / 有效期 | 必填 / `7d` |
| `CORS_ORIGIN` | 允许的前端源 | `http://localhost:5173` |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` | LLM | 必填 / `https://api.deepseek.com` / `deepseek-chat` |
| `SILICONFLOW_API_KEY` / `SILICONFLOW_BASE_URL` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` | 向量化 | 必填 / `https://api.siliconflow.cn/v1` / `BAAI/bge-m3` / `1024` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 种子管理员 | 必填（seed 脚本） |
| `UPLOAD_DIR` / `MAX_UPLOAD_BYTES` | 存储目录 / 大小上限 | `./data/uploads` / `52428800` |
| `CHUNK_TARGET_TOKENS` / `CHUNK_MAX_TOKENS` / `CHUNK_OVERLAP_TOKENS` | 切分 | `500` / `800` / `80` |
| `RETRIEVAL_TOP_K` / `RETRIEVAL_DENSE_TOP` / `RETRIEVAL_SPARSE_TOP` / `RRF_K` | 返回切片数 / 稠密召回数 / 关键词召回数 / RRF 常数 | `6` / `20` / `20` / `60` |
| `HISTORY_WINDOW` | 传给模型的历史消息条数 | `10` |
| `AGENT_MAX_SEARCH_CALLS` / `AGENT_RECURSION_LIMIT` | agent 单轮检索次数上限 / 执行步骤上限 | `2` / `8` |
| `LLM_PROVIDER` / `EMBEDDING_PROVIDER` | 测试/无 Key 时用 `fake` 跑通流程 | `deepseek` / `siliconflow` |
| `LANGSMITH_TRACING` / `LANGSMITH_API_KEY` | 可选：LangSmith 追踪 agent 运行 | 关闭 / — |

均经 `config/env.ts` 的 Zod schema 启动校验，缺项即启动失败。

## Phase 0: Research（详见 research.md）

已完成全部技术决策：Fastify、Drizzle、pgvector 混合检索方案、pg-boss、SiliconFlow BGE-M3（直接 `fetch` 调用 `/embeddings`）、**LangChain.js v1 Agent（`createAgent` + 检索工具）与 `@ai-sdk/langchain` 流式桥接**、AI Elements（非 ChatKit，理由见 ADR）、JWT、unpdf/mammoth、切分策略。

## Phase 1: Design Artifacts

- [data-model.md](./data-model.md)：7 张表 + pg-boss 内部 schema；HNSW / GIN 索引。
- [contracts/openapi.yaml](./contracts/openapi.yaml)：全部 REST 接口与真实流式接口约定。
- [quickstart.md](./quickstart.md)：环境准备、启动、验证与常见问题。
- [checklists/requirements.md](./checklists/requirements.md)：规格质量检查。

## Phase 2: Tasks（详见 tasks.md）

按用户故事分阶段：Setup → Foundational → US1(登录) → US2(知识库/入库) → US3(问答/引用) → US4(会话) → US5(调试/评测) → Polish。

## Complexity Tracking

无违反宪法的设计。说明三点被接受的取舍：
1. **pg-boss 在库内新建 `pgboss` schema**：属于 PostgreSQL 内部对象，不引入新组件，换取任务持久化与重启恢复（FR-027）。
2. **中文全文检索用 jieba 应用侧分词 + `simple` 配置 tsvector**：避免安装 `zhparser` 等 Postgres 扩展与镜像定制，代价是分词器升级需重建 `content_tsv`（提供重处理入口）。
3. **Agentic 检索（LangChain `createAgent`）**：由模型自主决定检索调用，比固定“先检索后生成”多一次模型往返、延迟略高且行为存在不确定性；通过系统提示强制先检索、工具调用上限（2 次/8 步）、空结果与无引用兜底（FR-044/048）控制风险。这是用户明确要求的 agent 架构取舍。
