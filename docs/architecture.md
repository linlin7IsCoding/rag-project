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
    Worker["apps/api worker<br/>pg-boss 消费入库任务"]
    Agent["LangChain v1 createAgent<br/>search_knowledge_base 工具"]
  end

  subgraph External["外部服务"]
    DS["DeepSeek<br/>deepseek-chat"]
    SF["SiliconFlow<br/>BAAI/bge-m3 (1024 维)"]
  end

  subgraph DB["PostgreSQL 17 + pgvector"]
    PG[("业务表 users / knowledge_bases /<br/>documents / chunks /<br/>conversations / messages / citations<br/>+ HNSW + GIN + pg-boss 队列")]
  end

  Web -->|"/api (dev: Vite proxy<br/>prod: nginx 反代)"| API
  API --> PG
  API --> Agent --> DS
  Agent -->|检索工具| PG
  API -->|入队| PG
  Worker -->|取任务| PG
  Worker --> SF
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

## 问答流程（US3 / US5）

```mermaid
sequenceDiagram
  participant U as 浏览器 (useChat)
  participant API as POST /api/chat
  participant A as LangChain Agent
  participant PG as PostgreSQL
  participant DS as DeepSeek

  U->>API: UIMessage[] + kbIds (+ conversationId)
  API->>PG: 校验用户/会话/知识库存在性与（可选）ready 文档
  API->>A: 历史窗口消息 + 系统提示
  A->>DS: 流式推理（必要时调用检索工具）
  A->>PG: 混合检索：dense top20 (HNSW) + sparse top20 (jieba→tsvector) → RRF(k=60)
  A->>A: 注册切片为引用 [n]，回填工具结果
  DS-->>A: 文本增量
  API-->>U: SSE (text-delta / tool 进度 / data-citations / error)
  API->>PG: 落库 messages + 实际引用的 citations 快照 + token 用量
```

- **引用口径**：只下发/持久化回答文本中实际出现 `[n]` 的来源（`CitationRegistry.referencedIn`）；无引用则不下发 `data-citations`、不落库。
- **无答案处理**：系统提示要求资料为空/无关/不足时只回复固定句“未在所选知识库中找到相关内容”，不引用、不标 `[n]`；无引用时服务端还会剥离残留 `[n]`。
- **流式契约**：AI SDK UI Message Stream（`@ai-sdk/langchain` 适配 LangChain 事件）；`X-Conversation-Id` 响应头回传新建会话 id，供前端同步路由。
- **停止生成**：客户端断开触发 `AbortController` 中止上游 LLM 请求，已生成内容以 `interrupted` 状态落库。

## 检索调试与质量回归（US5）

- `POST /api/retrieval/search` 暴露混合检索明细（切片原文、文档名、页码/标题路径、`denseRank` / `sparseRank` / `rrfScore`），前端 `/retrieval` 页面可视化。
- `eval/golden.jsonl`（33 有答案 + 6 无答案）与 `eval/run.ts`（`pnpm eval`）调用真实检索与聊天接口计算 hit rate@K、MRR、引用准确率、无答案拒答率，并与 `eval/baseline.json` 比较；阈值不达标退出码非 0。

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
    knowledge-bases/           知识库 CRUD 与聚合计数
    documents/                 上传、下载、删除、重试/重处理
    ingestion/                 parser / chunker / embedder / index-writer / queue / service
    retrieval/                 dense / sparse / rrf / service / routes
    chat/                      prompt / citation-registry / retriever-tool / model / service / routes
    conversations/             会话列表、详情、重命名、删除
    system/                    /api/health
apps/web/src/
  main.tsx / App.tsx           入口、ErrorBoundary、路由与守卫
  components/                  AppLayout、brand-mark、error-boundary、ui/*（shadcn）、ai-elements/*
  routes/                      LoginPage、kb/*、chat/*、retrieval/*、admin/*
  lib/                         api.ts（fetch 封装）、chat.ts（UIMessage 转换）、types.ts
  stores/                      zustand auth store
eval/                          golden.jsonl / baseline.json / run.ts
specs/001-rag-mvp/             spec / plan / tasks / contracts / data-model / research / quickstart
docs/                          本文件、验收记录
```

## 关键设计决策（详见 research.md 与 plan.md）

- 生成与向量化分别使用 DeepSeek 与 SiliconFlow `BAAI/bge-m3`（1024 维），维度由 `EMBEDDING_DIM` 校验且与 `chunks.embedding vector(1024)` 一致。
- 混合检索 RRF 融合（默认 k=60，dense/sparse 各 top20，最终 top6），中文关键词检索先用 jieba 分词再写 `simple` 配置的 tsvector。
- Agent 由 LangChain v1 `createAgent` 驱动，检索封装为工具，最多调用 `AGENT_MAX_SEARCH_CALLS` 次（默认 2）。
- 测试默认使用 Fake Embedding / Fake LLM，不访问外部网络；接口契约见 [openapi.yaml](../specs/001-rag-mvp/contracts/openapi.yaml)。
