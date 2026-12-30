# Tasks: RAG 知识库问答系统 MVP

**Input**: Design documents in `/specs/001-rag-mvp/`（plan.md、spec.md、research.md、data-model.md、contracts/openapi.yaml）
**Prerequisites**: plan.md、spec.md、research.md 已定稿

**Format**: `[ID] [P?] [Story?] 描述 — 文件路径`
- **[P]**：可与同阶段其他 [P] 任务并行（不同文件、无未完成依赖）
- **[US1]–[US5]**：所属用户故事（spec.md）
- 无故事标签的任务为 Setup / Foundational / Polish

**测试约定**：测试任务与实现并行编写；集成测试使用 Docker 中的测试库（`DATABASE_URL_TEST`）与 Fake 实现（`EMBEDDING_PROVIDER=fake` 使用确定性 Fake EmbeddingProvider；`LLM_PROVIDER=fake` 使用 `@langchain/core/utils/testing` 的脚本化 Fake ChatModel，编排“先发出检索工具调用、再输出最终回答”），不消耗真实 API。

---

## Phase 1: Setup（项目初始化）

- [x] **T001** 初始化 pnpm workspace：`package.json`（脚本 `dev`/`build`/`test`/`lint`/`typecheck`/`db:generate`/`db:migrate`/`db:seed-admin`）、`pnpm-workspace.yaml`（`apps/*`）、`tsconfig.base.json`（strict、ESM）、`.gitignore`、ESLint + Prettier 配置
- [x] **T002** [P] 编写 `docker-compose.yml`：`db` 服务使用 `pgvector/pgvector:pg17` 镜像，端口 5432、健康检查、具名卷；预留 `profiles: [prod]` 的 api/web 服务定义（T052 完成）
- [x] **T003** [P] 编写 `.env.example`，包含 plan.md「Configuration」表格中的全部变量与注释
- [x] **T004** [P] 脚手架 `apps/api`：package.json、tsconfig、`tsx watch` 开发脚本、vitest 配置
- [x] **T005** 脚手架 `apps/web`：Vite + React + TS、Tailwind、shadcn/ui（radix-nova 预设）初始化与基础组件（button/input/label/card/badge/table/dialog/select/alert-dialog/separator/skeleton）、react-router、TanStack Query、zustand、sonner、`vite.config.ts` 代理 `/api` → `http://localhost:3000`（AI Elements 组件安装并入 T040 执行）

## Phase 2: Foundational（阻塞所有用户故事）

- [x] **T006** `config/env.ts`：Zod 定义并校验全部环境变量（含 `EMBEDDING_DIM=1024` 字面量校验、`LLM_PROVIDER`/`EMBEDDING_PROVIDER` 测试开关）
- [x] **T007** `app.ts` + `server.ts`：创建 Fastify 实例，注册 pino（redact `authorization`、`password`、`apiKey`）、请求 ID、`@fastify/cors`（白名单）、`@fastify/helmet`、Zod type provider、统一错误处理（`lib/errors.ts` 错误码枚举 → `{ error: { code, message, details } }`）
- [x] **T008** [P] `GET /api/health`：返回 `{ status, db }`，DB 执行 `SELECT 1`（`modules/system/routes.ts`）
- [x] **T009** `db/schema.ts`：按 data-model.md 定义 users、knowledge_bases、documents、chunks、conversations、messages、citations 全部 Drizzle 表与关系
- [x] **T010** 迁移 `drizzle/0000_init.sql`：`CREATE EXTENSION IF NOT EXISTS vector`、建表、唯一索引、HNSW（`vector_cosine_ops`, m=16, ef_construction=64）与 GIN 索引；验证 `drizzle-kit generate` + 手写索引 SQL 可干净执行
- [x] **T011** `db/client.ts` + `plugins/db.ts`：postgres.js 连接池、drizzle 实例、迁移脚本入口 `db/migrate.ts`
- [x] **T012** `db/seed-admin.ts`：按 `ADMIN_EMAIL`/`ADMIN_PASSWORD` 幂等创建或提升 admin（Argon2id）
- [x] **T013** `plugins/auth.ts`：`@fastify/jwt` 注册；`authenticate` 装饰器（校验 JWT → 按 `sub` 查库 → `is_active` 为 false 拒绝）；`requireAdmin` preHandler
- [x] **T014** [P] 测试基础设施 `apps/api/tests/helpers/`：构建测试 app、连接 `DATABASE_URL_TEST`、每个用例前 TRUNCATE 业务表、Fake EmbeddingProvider（确定性哈希向量，1024 维）与 Fake LLM（按脚本流式输出）
- [x] **T015** 根 `package.json` 质量脚本：`lint`、`typecheck`、`test` 可一条命令跑通（当前允许无测试通过）

**Checkpoint**：`docker compose up -d db && pnpm db:migrate && pnpm dev` 后 `/api/health` 返回 ok。

## Phase 3: US1 - 团队成员登录与账号管理 (P1) 🎯 MVP

**Goal**: JWT 登录、admin 管理用户、停用即失效。
**Independent Test**: seed admin 登录 → `/auth/me` 成功；错误密码 401；admin 创建 member → member 登录成功、访问 `/users` 403；停用 member → 旧 token 被拒。
**FR**: FR-001 ~ FR-006

- [x] **T016** `modules/auth/routes.ts`：`POST /api/auth/login`（Zod 校验、Argon2 校验、统一 401、`@fastify/rate-limit` 10/min/IP、签发 JWT）与 `GET /api/auth/me`
- [x] **T017** `modules/users/routes.ts`：`GET /api/users`、`POST /api/users`、`PATCH /api/users/:userId`（姓名/角色/停用/重启用/重置密码；禁止停用自己或最后一个 admin）；全部要求 admin
- [x] **T018** [P] [US1] API 测试 `tests/auth.test.ts`、`tests/users.test.ts`：覆盖 spec US1 全部 6 条验收场景与 FR-001~006
- [x] **T019** [US1] 前端：`stores/auth.ts`、`lib/api.ts`（Bearer 注入、401 清登录态跳转、错误解析）、`routes/login/` 登录页、`ProtectedRoute` 与 `AdminRoute` 守卫、布局壳（顶栏导航 + 退出登录）
- [x] **T020** [US1] `routes/admin/users/` 用户管理页：列表、创建、停用/启用、改角色、重置密码

## Phase 4: US2 - 知识库与文档入库 (P1) 🎯 MVP

**Goal**: 知识库 CRUD；上传 PDF/DOCX 异步解析、切分、向量化并入库。
**Independent Test**: 建库 → 传 PDF + DOCX → 轮询至 ready → `chunks` 行数与 `chunk_count` 一致且含向量。
**FR**: FR-010 ~ FR-012, FR-020 ~ FR-028

- [x] **T021** [P] [US2] `modules/knowledge-bases/routes.ts` + service：列表（含 documentCount/readyDocumentCount 聚合）、创建（重名 409）、详情、重命名、删除（DB 级联 + 删除 `data/uploads/<kbId>` 目录）
- [x] **T022** [P] [US2] `lib/token-estimate.ts` + `modules/ingestion/chunker.ts`：标题路径分段、递归切分（目标 500 / 最大 800 / 重叠 80）、标题前缀、超长句硬切兜底；导出纯函数
- [x] **T023** [US2] `modules/ingestion/parser.ts`：PDF（`unpdf` 逐页提取，过滤空页，全空抛 `未提取到文本`，记录 pageCount）；DOCX（`mammoth.convertToHtml` + `htmlparser2` 维护标题栈，输出 `{ text, headingPath }[]`）；统一为 `ParsedBlock[]`
- [x] **T024** [US2] `modules/ingestion/embedder.ts`：`EmbeddingProvider` 接口 + 直接 `fetch` 调用 SiliconFlow `/embeddings`（`model: 'BAAI/bge-m3'`、`encoding_format: 'float'`、校验 1024 维；外层 batch=32、并发 2、3 次指数退避重试、L2 归一化）+ Fake 实现（偏差说明：未使用 `@langchain/openai` `OpenAIEmbeddings`，避免为单一 REST 接口引入额外 SDK）
- [x] **T025** [US2] `modules/ingestion/index-writer.ts`：jieba 分词 → `to_tsvector('simple', ...)` → 事务内删除旧 chunks、插入新 chunks（含 embedding、content_tsv）、更新 documents 状态与计数
- [x] **T026** [US2] `plugins/jobs.ts` + `worker.ts`：pg-boss 启动、`document-ingest` 队列（retryLimit=2、retryDelay=30、expireInSeconds=600、singletonKey）；worker 处理器完成状态机 `pending → processing → ready|failed`，写入前校验文档仍存在，异常映射为可读 `error_message`；每 5 分钟巡检 processing 超时（>10 分钟）标 failed
- [x] **T027** [US2] `modules/documents/routes.ts`：上传（`@fastify/multipart`，校验扩展名/MIME/`file-type` 魔数/大小 → 413、SHA-256 判重 → 409、存储文件、插 pending、入队、202）；列表；详情；删除（进行中任务防回写）；`reprocess`（处理中 409）；`GET /file` 下载
- [x] **T028** [P] [US2] 单元测试 `tests/chunker.test.ts`、`tests/parser.test.ts`（含无文本 PDF、超长段落、标题路径、重叠）
- [x] **T029** [US2] 集成测试 `tests/ingestion.test.ts`：上传 → worker 处理后 ready、切分数、向量非空；重复内容 409；非法类型 400/413；扫描件类 PDF failed 含原因；重处理不重复；处理中删除无残留；mock 嵌入失败触发重试与 failed
- [x] **T030** [P] [US2] API 测试 `tests/knowledge-bases.test.ts`、`tests/documents.test.ts`：覆盖 spec US2 全部验收场景
- [x] **T031** [US2] 前端 `routes/kb/` 列表页：知识库卡片（文档数/ready 数）、新建/重命名/删除弹窗
- [x] **T032** [US2] 前端 `routes/kb/KbDetailPage.tsx`（路由 `/kb/:kbId`）：拖拽/点击上传（仅接受 .pdf/.docx、显示上传进度与错误）、文档表格（状态徽章、切片数、大小、时间、错误原因）、`useQuery` 轮询（存在 pending/processing 时 2s）、重试/重新处理/删除/下载

## Phase 5: US3 - 流式问答与引用 (P1) 🎯 MVP

**Goal**: 混合检索 + DeepSeek 流式 + 引用快照 + 前端对话体验。
**Independent Test**: 在含答案的知识库提问，流式回答带 `[n]`，Sources 面板显示对应文档与片段；无答案问题不产生引用；刷新后引用仍展示。
**FR**: FR-030 ~ FR-034, FR-040 ~ FR-047

- [x] **T033** [US3] `modules/retrieval/search.ts`：混合检索 SQL（稠密 top20 + 全文 top20 + RRF k=60 + kbIds 过滤 + 仅 ready 文档），返回三路排名与分数；空 kbIds 抛 400；常量取自配置
- [x] **T034** [US3] `modules/retrieval/routes.ts`：`POST /api/retrieval/search`（含可选 topK 1..10）
- [x] **T035** [P] [US3] 集成测试 `tests/retrieval.test.ts`：构造已知切片验证排序、过滤（其他知识库/非 ready 文档不出现）、中文关键词命中、空结果、无权限/参数校验
- [x] **T036** [US3] `modules/chat/prompt.ts` + `modules/chat/retrieval-tool.ts`：系统提示（必须先调用检索工具、仅依据工具结果、`[n]` 引用、未找到规则、同语言）；LangChain `tool('search_knowledge_base')` 工厂：闭包持有 `kbIds`、调用计数与 `CitationRegistry`（按 chunkId 去重、首次出现分配全局递增编号 `[n]`、累积 citations 快照），调用 `hybridSearch` 并返回编号化结果文本，空结果返回固定文案，超过 `AGENT_MAX_SEARCH_CALLS` 返回上限提示
- [x] **T037** [US3] `modules/chat/model.ts`：`ChatDeepSeek`（`@langchain/deepseek`，env 配置模型名/baseURL/apiKey）+ 测试用脚本化 Fake ChatModel（`LLM_PROVIDER=fake` 时可本地无 Key 跑通）+ 上游错误映射
- [x] **T038** [US3] `modules/chat/routes.ts`：`POST /api/chat`：解析 UIMessage 取最后用户问题（空/超 2000 → 400）；解析或创建会话并写 `X-Conversation-Id`；所选库无 ready 文档 → 固定提示流（不构建 agent、不持久化 citations）；否则 `toBaseMessages`(最近 HISTORY_WINDOW 条) → `createAgent({ model, tools: [retrievalTool], systemPrompt })` → `agent.streamEvents({ messages }, { version: 'v2', signal, recursionLimit })` → `toUIMessageStream` → `createUIMessageStreamResponse`；流末尾下发 `data-citations` 自定义部分（必要时 TransformStream 兜底）；无引用时剥离文本中的 `[n]`；结束后持久化助手消息、citations 快照、usage、会话时间与标题；abort 保存 interrupted，错误保存 failed
- [x] **T039** [P] [US3] API 测试 `tests/chat.test.ts`（Fake ChatModel / Fake Embedder）：脚本化“先调用检索工具再回答”的流式输出、文本与 `data-citations` 正常下发、消息与 citations 落库、两次检索命中相同切片编号去重且全局递增、工具空结果不产生引用并剥离 `[n]`、无 ready 文档不调用模型、达到调用上限停止、abort 保存 interrupted、上游错误保存 failed、参数校验
- [x] **T040** [US3] 前端 `routes/chat/` 对话页（`ChatPage.tsx`）：知识库多选器（`DropdownMenuCheckboxItem`）、`useChat` + `DefaultChatTransport('/api/chat')`（自定义 fetch 附带 token 并在响应头读取 `X-Conversation-Id` 写入状态）、`PromptInputProvider` 保留校验失败时的输入；`Conversation`/`Message`/`MessageResponse`/`PromptInput`/`Tool`/`Spinner` 组件组装（说明：新版 AI Elements 注册表已合并 `Response`→`MessageResponse`、移除 `Loader`，改用 `ui/spinner`）；空消息与无 ready 文档的前置校验
- [x] **T041** [US3] 引用展示：从消息的 `data-citations` 部分读取 citations；`Response` 内 `InlineCitation` 按 `[n]` 关联；`Sources` 组件渲染来源列表；点击打开片段抽屉（文档名、页码/标题路径、片段原文）
- [x] **T042** [US3] 对话交互细节：工具调用（`tool-*` 部分）渲染为“正在检索知识库：{query} / 命中 N 条”状态；停止生成按钮（`useChat().stop`）、失败消息重试、生成中禁用发送、自动滚动、错误 toast

## Phase 6: US4 - 会话历史管理 (P2)

**Goal**: 会话列表、历史恢复、重命名、删除、按用户隔离。
**Independent Test**: 对话后刷新/重开，会话侧栏可见，点开恢复消息与引用；其他用户访问返回 404。
**FR**: FR-050, FR-051

- [x] **T043** [US4] `modules/conversations/routes.ts`：`GET /api/conversations`（仅本人，倒序）、`GET /api/conversations/:id`（含消息与 citations 快照）、`PATCH` 重命名、`DELETE`；非本人一律 404（`dto.ts` 定义 zod 响应 schema；`service.ts` 以 `userId` 过滤，重命名不改 `updatedAt`；删除依赖 FK 级联清理消息与引用；`GET :id` 用户消息也返回 `citations: []`）
- [x] **T044** [P] [US4] API 测试 `tests/conversations.test.ts`：隔离（他人会话 404）、继续对话复用会话、标题生成（≤30 字）、删除级联（另覆盖 401、列表排序与续聊置顶、详情消息/引用快照、重命名校验、源文档删除后引用快照保留；8 个用例）
- [x] **T045** [US4] 前端会话侧栏：列表、新建对话、打开历史（将 DB 消息转换为 UIMessage，citations 转为同样的 `data-citations` 消息部分以便复用引用渲染）、重命名、删除；`/chat/:conversationId` 路由同步（`ChatSidebar.tsx` + 移动端“历史”下拉；失败消息空内容回退为“生成失败：…”文本；新建会话通过 `setMessages` 注入而非 remount，切换/新建时重置消息并失效缓存）

## Phase 7: US5 - 检索调试与质量回归 (P3)

**Goal**: 可视化查看检索结果；黄金集评测脚本可量化回归。
**Independent Test**: `/retrieval` 页面返回三路排名；`pnpm eval` 输出指标并与 `eval/baseline.json` 对比。
**FR**: FR-034；SC-003、SC-004

- [x] **T046** [US5] `eval/golden.jsonl`：编写 ≥ 30 题黄金集（含问题、kb 名、标准答案要点、预期来源文档/页码或标题路径）+ ≥ 5 条无答案问题（39 题：33 有答案 + 6 无答案，面向知识库「测试文档」中的《具体需求文档.pdf》25 页）
- [x] **T047** [US5] `eval/run.ts`：对每道题调用检索调试接口与聊天接口（或检索+生成服务直调），计算 hit rate@K、MRR、引用准确率、无答案拒答率；与 `eval/baseline.json` 对比并输出报告；根脚本 `pnpm eval`（Node 原生运行，支持 `--no-chat`/`--limit`/`--update-baseline`，自动清理临时会话；配套修复：仅下发/持久化回答实际 `[n]` 引用的 citations，保证无答案不产生引用）
- [x] **T048** [P] [US5] 前端 `routes/retrieval/` 检索调试页：查询输入、知识库多选、结果卡片展示内容/文档名/位置/denseRank/sparseRank/rrfScore（`/retrieval` 路由与顶部导航/对话侧栏入口；空查询与未选知识库前端提示，结果含命中数/耗时，loading/error/空结果状态）

## Phase 8: Polish & Cross-Cutting

- [x] **T049** [P] `README.md` 与 `docs/`：项目简介、架构图、开发与部署指引（链接 quickstart）（新增 `docs/architecture.md` 架构与流程图、`docs/acceptance.md` 验收记录；README 补充 docs 链接与生产部署段）
- [x] **T050** [P] 安全复查：密钥未进前端产物（检查 `vite build` 输出）、日志脱敏、上传路径不与用户输入直接拼接、错误信息不泄露内部细节（结果见 `docs/acceptance.md`；修复：入库 `EmbeddingUpstreamError` 不再把上游响应/环境变量名写入 `errorMessage` 展示给用户，统一为安全文案并保留服务端日志）
- [x] **T051** [P] 前端体验：空状态、加载骨架、错误边界、移动端基本可用、a11y 基础（按钮 aria-label）（新增全局 `ErrorBoundary`；补齐对话输入/用户表角色与操作按钮 aria-label、表格 `sr-only` 描述、窄屏隐藏用户名与标题区 `flex-wrap`）
- [x] **T052** 生产 Dockerfile：`apps/api` 与 `apps/web`（多阶段构建，web 由 nginx 托管并反向代理 `/api`）；补全 `docker-compose.yml` 的 prod profile（`apps/api/Dockerfile` 仅生产依赖+非 root+迁移/种子/API 启动链；`apps/web/Dockerfile` + `nginx.conf` SPA/反代/SSE 关缓冲；`.dockerignore` 排除 `.env`/`data`；**本机无 Docker CLI，未实际构建运行，待有 Docker 环境验证**）
- [x] **T053** 按 quickstart.md 做全流程人工验收，逐条核对 spec.md 的 SC-001 ~ SC-007 并记录结果（记录见 `docs/acceptance.md`：SC-001~SC-006 通过，含检索 P95 290ms、首 token 均值 1.1s、25 页 PDF 入库 3.3s 样点；SC-007 因无 Docker 未实测，已静态核对部署文件）
- [x] **T054** 跑通黄金集评测并写入 `eval/baseline.json`；如 SC-003/SC-004 不达标，调整切分/提示词/检索参数后重测（首轮无答案拒答率 33.3%：收紧系统提示 + citations 仅保留回答实际引用的 `[n]`；复测 hit rate@6 100%、MRR 0.709、引用准确率 97.0%、无答案拒答率 100%，基线已写入；`pnpm eval` 退出码 0）
- [x] **T055** 最终 Constitution Check + `pnpm lint && pnpm typecheck && pnpm test` 全部通过；更新 spec 状态为 Implemented（六项原则复核 PASS；80 个后端测试通过，lint/typecheck/build 通过）

---

## Dependencies & Execution Order

### 阶段依赖

- **Setup (Phase 1)** → **Foundational (Phase 2)** → 所有用户故事
- **US1 (Phase 3)**：无业务依赖，但所有受保护接口依赖 T013（auth 插件）
- **US2 (Phase 4)**：依赖 US1（上传需要登录用户）与 Foundational 的 DB/迁移
- **US3 (Phase 5)**：依赖 US2（需要已入库数据）；T033/T036/T037 可与 US2 尾部并行开发（纯模块）
- **US4 (Phase 6)**：依赖 US3 的会话/消息落库
- **US5 (Phase 7)**：依赖 US3（检索与问答接口）；T046/T048 可在 US2 完成后提前做

### 关键路径

T001 → T002/T004/T005 → T006~T013 → T016/T017 → T021 → T026 → T027 → T033 → T038 → T040/T041 → T043 → T045 → T053 → T055

### 并行机会

- Phase 1 内 T002–T005 可并行
- Phase 4：T021、T022、T028 互相独立；T031/T032 前端必须等 T027 接口完成（可先按 openapi.yaml mock）
- Phase 5：T035、T036、T037 可并行；前端 T040 可依据 openapi.yaml 先行开发
- Phase 8：T049、T050、T051 可并行

### 测试任务

- 每个用户故事的测试任务（T018、T028–T030、T035、T039、T044）应与对应实现同步编写；集成测试需先有 T014 测试基础设施

## Implementation Strategy

### MVP First（US1 + US2 + US3）

1. 完成 Phase 1–2（骨架可跑）
2. 完成 US1（可登录、可管用户）
3. 完成 US2（可上传、可入库）
4. 完成 US3（可问答、可引用）→ **停在这里做一次端到端验证（SC-001/SC-002/SC-005），此时已是可用 MVP**
5. 再逐步交付 US4（历史会话）、US5（评测与调试）、Polish

### 每完成一个用户故事

- 跑 `pnpm lint && pnpm typecheck && pnpm test`，对照该故事的 Acceptance Scenarios 走查，勾选 tasks，必要时回填 spec。
