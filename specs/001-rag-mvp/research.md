# Research & Decisions (ADR)

**Feature**: 001-rag-mvp | **Date**: 2026-12-30

每个决策记录：Decision / Rationale / Alternatives considered。

## R1. 运行时与 Web 框架：Node.js 24 LTS + TypeScript + Fastify 5

- **Decision**: 后端使用 Node.js 24 LTS + 严格模式 TypeScript，Web 框架选 Fastify 5，配合 `fastify-type-provider-zod` 做基于 Zod 的类型化路由。
- **Rationale**: 团队以 React/TS 为主，前后端同语言降低认知成本；Fastify 性能好、内置 pino 日志与 JSON Schema 校验、插件模型清晰（cors/jwt/multipart/rate-limit 均为官方插件），且原生支持流式响应（AI SDK 的 UI 消息流可直接 pipe）。
- **Alternatives**: Express（生态最大但异步/校验/类型体验弱，需拼装许多中间件）；NestJS（工程化强但样板多，对小型服务过重）；Hono（轻巧但 Node 侧生态与插件不如 Fastify 丰富）。

## R2. ORM 与迁移：Drizzle ORM + drizzle-kit

- **Decision**: Drizzle ORM（`postgres.js` 驱动）+ drizzle-kit 生成迁移。
- **Rationale**: TS 优先、类型推导强；对 pgvector 有一等支持（`vector('embedding', { dimensions: 1024 })`、`cosineDistance()`、HNSW 索引声明）；复杂混合检索可直接写 `sql` 模板，不被 ORM 限制。
- **Alternatives**: Prisma（DX 好但向量/自定义 SQL 与原生类型支持较弱，较重）；Kysely（查询构建器好，但 schema/迁移与向量支持不如 Drizzle 完整）；手写 SQL（可控但缺迁移与类型）。

## R3. 向量库：PostgreSQL + pgvector（HNSW）

- **Decision**: 在现有 PostgreSQL 中启用 `vector` 扩展，`chunks.embedding vector(1024)`，建 `HNSW (vector_cosine_ops)` 索引 (`m=16, ef_construction=64`)。嵌入统一做 L2 归一化。
- **Rationale**: 用户约束“不引入新组件”；小规模（< 5 万切片）下 pgvector 性能足够；向量可与元数据在一个事务内一致写入/删除（重处理替换切片天然原子）；HNSW 在 pgvector ≥ 0.5 稳定可用。
- **Alternatives**: Qdrant/Milvus（引入新组件、双写一致性成本）；Chroma（同样引入组件，且生产性弱）；Postgres 内 `ivfflat`（召回受列表数影响，HNSW 更省心）。

## R4. 混合检索：稠密向量 + jieba/tsvector 关键词 + RRF 融合

- **Decision**: 查询同时走两路：① 向量余弦 top 20；② 应用侧用 `@node-rs/jieba` 对切片与查询分词，`to_tsvector('simple', 分词串)` 存入 `chunks.content_tsv`（GIN 索引），查询用 `plainto_tsquery` + `ts_rank_cd` 取 top 20；两路用 RRF（k=60）融合取 top 6。
- **Rationale**: 中文关键词命中（编号、专有名词、错误码）对纯向量检索是明显补强；RRF 无需分数归一化，工程简单。BGE-M3 的稀疏向量在 pgvector 中无原生稀疏索引可用，因此不用 sparse 输出，改用 Postgres 全文检索实现词法通道。
- **Alternatives**: 纯向量检索（MVP 可跑，但召回多样性差，留出扩展难度）；`pg_trgm` 相似度（对短关键词有效但对中文泛化差）；安装 `zhparser`/`pg_bigm` 扩展（需定制镜像，违背最小运维）；`sparsevec` 存 BGE-M3 sparse（索引支持与查询复杂，收益不抵成本）。

## R5. 向量化：SiliconFlow 托管 BGE-M3（1024 维），直接 `fetch` 调用 `/embeddings`

- **Decision**: 直接 `fetch` 调用 SiliconFlow 兼容 OpenAI 的 `POST {EMBEDDING_BASE_URL}/embeddings`（`model: 'BAAI/bge-m3'`、`encoding_format: 'float'`，校验 1024 维）调用托管 BGE-M3；应用侧封装 `EmbeddingProvider` 接口（`SiliconFlowEmbeddingProvider`），外层批量 32、并发 2、重试 3 次、L2 归一化。
- **Rationale**: 无 GPU 且后端为 Node，本地跑 BGE-M3（Torch）不现实；BGE-M3 中文效果与 8K 上下文适合长切片；托管 API 零运维、成本低；嵌入只有一个 REST 接口，直接用 Node 内置 `fetch` 实现（约百余行、可完全控制批大小/重试/超时），比为它引入 `@langchain/openai` 依赖更轻，也不绑死 LangChain 生态。索引与查询必须同模型，因此在配置中固化 `EMBEDDING_MODEL`/`EMBEDDING_DIM`，更换需重建。
- **Alternatives**: 本地 Ollama bge-m3（需常驻新组件、CPU 慢，违背“不新增组件”与无 GPU）；`@huggingface/transformers` 在 Node 跑 ONNX（模型加载与 CPU 推理在服务进程内占用大）；阿里云百炼 `text-embedding-v4`（可用，但需换模型并按新维度建索引）。

## R6. Agent 框架：LangChain.js v1（`createAgent`，底层 LangGraph）

- **Decision**: 后端问答使用 `langchain` v1 的 `createAgent` 构建单 agent：模型 `ChatDeepSeek`（`@langchain/deepseek`），挂载一个按请求创建的检索工具 `search_knowledge_base`（封装混合检索 + 引用编号注册表），`systemPrompt` 约束“先检索再回答”与引用规则，并设置工具调用上限（`AGENT_MAX_SEARCH_CALLS=2`）与 `recursionLimit`（8）。
- **Rationale**: 用户指定 LangChain 作为后端 agent 框架；v1 的 `createAgent` 基于 LangGraph 运行时，支持工具调用、`streamEvents` v2 流式事件与中间件，生态成熟；把 RAG 做成工具即“agentic RAG”，模型可按需改写查询、多轮检索，后续增加工具（文档摘要、元数据过滤等）无需改架构。
- **Alternatives**: 旧 `AgentExecutor`/`createReactAgent`（v1 已弃用）；手写 LangGraph `StateGraph`（可控但样板多，单工具场景不需要）；Vercel AI SDK `generateText` + tools（轻量，但用户明确要 LangChain）；Mastra 等其他 TS agent 框架（生态小于 LangChain）。
- **Notes**: DeepSeek 模型名以 `GET /v1/models` 实际可用为准，通过 `DEEPSEEK_MODEL` 配置（供应商模型更名时不改代码）；DeepSeek 的 OpenAI 兼容层对部分参数支持不完整，工具调用与流式需联调实测。
- **落地细节**：`@ai-sdk/langchain` v3 的 `toUIMessageStream(agent.streamEvents(...))` 不转发工具入参且工具输出为序列化 `ToolMessage`，服务端在流转换中补齐 `tool-input-available` 并归一化输出（见 plan.md 问答实现备注）；测试与无 Key 本地开发用 `ScriptedFakeChatModel`（LangChain `BaseChatModel` 子类，输出 tool_call_chunks 与分片文本）。

## R7. 前端对话框架：AI SDK UI（`useChat`）+ AI Elements（不用 ChatKit）

- **Decision**: 对话界面使用 AI Elements（shadcn 风格的现成对话组件：Conversation、Message、PromptInput、Response、Sources、InlineCitation 等）配合 `@ai-sdk/react` 的 `useChat`。
- **Rationale**: 开箱提供对话、输入框、Markdown 渲染、来源/行内引用、工具调用进度等 RAG 所需组件，代码归属项目、可定制；与后端经 `@ai-sdk/langchain` 桥接后零胶水（见 R15）；不绑定任何模型厂商账号。
- **Alternatives**: **OpenAI ChatKit**（用户最初提到）：官方服务端 SDK 仅 Python；Node 只有社区移植包或需手写协议；生产环境必须在 OpenAI 平台注册域名换取 `domainKey`，UI 脚本从 OpenAI CDN 加载并访问 OpenAI 校验接口——对“Node 后端 + DeepSeek + 自托管”不友好且引入外部平台依赖，故不采用。Assistant UI（同为开源聊天 UI 框架，但引用/来源组件需自建，和 AI SDK 生态组合不如 AI Elements 顺滑）。

## R8. 后台任务队列：pg-boss（PostgreSQL 内）

- **Decision**: 使用 pg-boss 在同一个 Postgres 中承载入库任务队列，独立 worker 进程消费；`retryLimit=2`、`expireInSeconds=600`、`singletonKey=documentId`。
- **Rationale**: 满足“不新增组件”约束的同时获得持久化、重试、重启恢复、并发控制（FR-027）；API 与队列同库，无额外连接配置。
- **Alternatives**: 进程内队列（`p-queue` + setImmediate，重启丢任务，不满足 FR-027）；BullMQ + Redis（需引入 Redis，违背约束）；数据库轮询表自建队列（重复造轮子）。

## R9. 鉴权：JWT（`@fastify/jwt`，HS256）+ Argon2

- **Decision**: 无状态 JWT 放 `Authorization: Bearer`，有效期默认 7 天；密码用 `@node-rs/argon2`（argon2id）；不开放注册，管理员种子脚本 + 管理员创建成员；每次鉴权按 `sub` 校验 `is_active`。
- **Rationale**: 小团队 SPA 场景最简单；按 `sub` 查库校验解决“停用即失效”（FR-005）；`@fastify/rate-limit` 保护登录。选 `@node-rs/argon2` 而非 `argon2`：Rust N-API 预编译二进制，免 node-gyp 编译（Node 25 上 `argon2` 包源码编译失败）。
- **Alternatives**: Cookie + Session（需要会话存储，虽可放 Postgres，但 SPA 跨源配置更繁琐）；refresh token + 短期 access token（本期团队内部使用，复杂度不划算，后续可加）。

## R10. 文档解析：`unpdf`（PDF）+ `mammoth`（DOCX）

- **Decision**: PDF 用 `unpdf`（pdfjs 封装，按页提取文本，API 简洁、ESM/Node 友好）；DOCX 用 `mammoth.convertToHtml` + `htmlparser2` 遍历标题层级得到“段落 + 标题路径”。
- **Rationale**: 两者均为纯 JS、无原生依赖、安装简单；能保留 PDF 页码与 DOCX 标题结构，支撑 FR-022 与切分策略。
- **Alternatives**: `pdf-parse`（维护慢、按页能力弱）；`pdfjs-dist` 直接用（底层繁琐）；`docx` 手解析（无样式语义）。

## R11. 切分策略：结构感知 + 长度控制 + 标题前缀

- **Decision**: 按 DOCX 标题路径 / PDF 页面分段，段内递归按句子切分至目标 500 token、上限 800、重叠 80（CJK 字符≈1 token，其余 4 字符≈1 token）；每块前缀标题路径。
- **Rationale**: 小规模、文本型文档下，标题感知能显著提升命中质量；标题前缀让脱离原文的切片仍带上下文；规则简单可单测。
- **Alternatives**: 固定长度滑动窗口（简单但切断语义）；父子块 / 句子窗口（好但增加检索与存储复杂度，列为后续迭代）；LangChain `RecursiveCharacterTextSplitter`（引入较重依赖，规则不外乎如此）。

## R12. 中文分词：`@node-rs/jieba`

- **Decision**: 使用 `@node-rs/jieba`（Rust napi 绑定）对切片与查询进行分词，供 full-text 通道使用。
- **Rationale**: 速度快、内存可控、安装即用，无需训练或配置；与 Postgres 内置解析器组合即可实现中文全文检索。
- **Alternatives**: `nodejieba`（C++ 编译，安装易失败）；`Intl.Segmenter`（ICU 中文分词粒度偏字，效果一般）；`zhparser` 扩展（需换镜像）。

## R13. 测试：Vitest + Fastify `inject` + Fake Provider

- **Decision**: 单元与集成测试统一 Vitest；API 测试用 `app.inject()`，不真正监听端口；集成测试连接 Docker 中的 Postgres（每次测试事务/清表）；嵌入注入 Fake `EmbeddingProvider`，LLM 使用 `FakeListChatModel` / 脚本化 Fake ChatModel（`@langchain/core/utils/testing`，可编排“先发出工具调用、再输出最终回答”），不消耗真实 API。
- **Rationale**: 快、确定性、零外部成本；可验证验收标准中的关键路径（权限、入库状态机、检索排序、agent 工具调用与引用落库）。

## R14. 前端工程：Vite + React + TS + Tailwind + shadcn/ui + AI Elements

- **Decision**: Vite 构建；Tailwind + shadcn/ui 作为基础组件层；AI Elements 作为对话组件层；TanStack Query 管服务端状态；Zustand 管登录态与少量 UI 状态。
- **Rationale**: AI Elements 基于 shadcn 体系，组件代码在仓库内可改；React 19 + Vite 组合成熟；Query 的 `refetchInterval` 天然适配文档状态轮询。
- **Alternatives**: Next.js（后端已是独立 Fastify，Next 的服务端能力用不上，且部署更重）；纯手写对话组件（重复实现流式消息渲染、滚动、Markdown）。

## R15. LangChain 流 ↔ AI SDK UI Message Stream 桥接：`@ai-sdk/langchain`

- **Decision**: 后端用 `@ai-sdk/langchain` 的 `toUIMessageStream` 把 `agent.streamEvents(..., { version: 'v2' })` 的输出转换为 AI SDK UI Message Stream，由 Fastify 以 `text/event-stream` 返回；历史消息用同包的 `toBaseMessages` 从 UIMessage 转为 LangChain 消息。引用快照通过 UI Message Stream 的自定义数据部分 `data-citations` 下发（适配器 v3 支持 LangGraph `custom` 流模式；若当前版本对自定义部分支持不完整，则以 TransformStream 在流末尾追加该部分兜底）。
- **Rationale**: 前端保留 AI Elements / `useChat` 现成组件不变，后端自由使用 LangChain；适配器 v3 原生支持文本增量、工具调用与工具结果（工具进度可直接用 AI Elements `Tool`/`Task` 渲染）、以及 LangChain 来源注解，协议层不用自研。
- **Alternatives**: 前端改用 `@langchain/langgraph-sdk` 的 `useStream`（需要 LangGraph Server / 平台部署形态，等于新增一个服务）；后端手写 UI Message Stream 协议（用 `createUIMessageStream` 自行写入 text/tool/data 部分，作为适配器不可用时的退路）；换用 Assistant UI 的 LangGraph runtime（放弃 AI Elements）。

## R16. 检索作为 LangChain 工具 + 引用编号注册表

- **Decision**: 不引入 LangChain 的 PGVectorStore/Retriever 包管理数据，保留自有 `chunks` 表与混合检索 SQL，以 LangChain `tool('search_knowledge_base', ...)` 包装。工具工厂按请求创建，闭包持有 `kbIds`、本轮检索调用计数与 `CitationRegistry`（按 `chunkId` 去重、首次出现分配全局编号 `[n]`）。工具把编号后的切片文本返回给模型；注册表累积 citations 快照，流结束后一并下发与落库。
- **Rationale**: 混合检索（pgvector + jieba/tsvector + RRF + 知识库/状态过滤）超出 LangChain PGVector 内置检索的能力，作为工具复用现有实现改动最小；编号与引用控制权留在服务端，agent 多次检索时编号不冲突、可去重；工具内计数保证调用上限不依赖模型自觉。
- **Alternatives**: `@langchain/pgvector` 的 PGVectorStore（只支持向量相似度，需另建表，与 Drizzle schema 割裂）；每次检索独立编号（多次调用会出现重复 `[1]`，前端无法映射来源）；把检索放在 agent 之前固定执行（失去 agent 多轮检索能力，不符合“agent 框架”诉求）。

## R17. DeepSeek 接入：`@langchain/deepseek`（`ChatDeepSeek`）

- **Decision**: 使用 LangChain 官方 DeepSeek 集成包 `ChatDeepSeek`（默认 baseURL `https://api.deepseek.com`，读取 `DEEPSEEK_API_KEY`），模型名由 `DEEPSEEK_MODEL` 配置（默认 `deepseek-chat`）。
- **Rationale**: 官方 provider 保留 DeepSeek 特有字段（如 `reasoning_content`），而用 `ChatOpenAI` 指向 DeepSeek baseURL 会丢失这些字段；模型名可配置，供应商更名/上下线模型时只需改环境变量。
- **Alternatives**: `@langchain/openai` 的 `ChatOpenAI` + `configuration.baseURL`（可行，作为备选）；直接用 OpenAI SDK 手写调用（脱离 LangChain 生态）。
