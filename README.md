# RAG 知识库问答系统（文档 + GitHub 代码知识库）

面向团队内部的 RAG 知识库问答应用：上传 **PDF / DOCX** 文档，或填写 **GitHub 仓库地址**建立代码知识库；通过混合检索（向量 + 关键词 + RRF 融合）与 LangChain Agent 工具调用，让 DeepSeek 生成可追溯引用的流式回答——文档引用精确到页码与章节，代码引用精确到相对路径与起止行号。

![代码知识库跨文件问答：工具调用、带行号引用与来源卡片](docs/screenshots/chat-code-qa.jpg)

> 上图：在「ky 代码库」提问 `getRetryTimingHeader 定义在哪个文件？它在哪个文件里被调用？`，Agent 通过 `find_code_references` 定位定义与调用点，回答给出 `路径:行号` 与可点击的来源卡片。

## 这个项目做了什么

- **文档知识库**：PDF / DOCX 上传（扩展名 + MIME + 魔数校验、50MB 上限、SHA-256 同库去重）→ 异步入库（解析 → 标题感知切片 → BGE-M3 嵌入）→ pg-boss 状态机（`pending → processing → ready / failed`）→ 重新处理、下载、删除。
- **代码知识库（GitHub 仓库）**：只需仓库地址与可选分支/提交；后台任务解析 commit、流式拉取 tarball 快照（限额 + 路径穿越防护，不落盘），按 `sha256(path + 内容)` 做**增量同步**（未变文件不重新嵌入，删除/新增/修改精确同步）；`web-tree-sitter`（WASM）解析 TS / TSX / JS / JSX / Python，按函数 / 类 / 方法 / 模块切块并落库**符号表**与**相对 import 解析**（解析失败自动降级按行窗口切分）。
- **混合检索与代码感知排序**：pgvector 稠密 top20 + 关键词 sparse top20（jieba + 标识符驼峰/下划线/数字拆分写入 `tsvector`）+ RRF(k=60)；代码知识库额外把查询中的**符号名精确命中**作为 3× 权重信号参与融合，解决测试文件/大文件在纯向量与词频上压过源码定义的问题。检索结果返回 `sourceType / startLine / endLine / language / symbolName / symbolKind`。
- **跨文件问答 Agent**：LangChain.js v1 `createAgent` + DeepSeek 流式输出；默认检索**全部知识库**（无需手动选择，接口仍保留可选 `kbIds` 用于定向检索与离线评测），注册 `search_knowledge_base`，知识库含已就绪代码文件时额外注册 `read_code_file`（按行读取 / 大纲 / 截断 / 多库歧义候选）与 `find_code_references`（`code_symbols` 精确查定义 + 词边界查使用位置并附 ±2 行上下文），共享 `AGENT_MAX_CODE_READS` 预算；只有回答中实际出现的 `[n]` 才会下发和落库引用。
- **对话与引用**：流式回答（AI SDK UI Message Stream）、行内 `[n]` 悬浮卡片、来源面板、引用详情弹窗；引用快照落库并可随会话历史恢复；无答案时明确回复“未在知识库中找到相关内容”且不产生引用。
- **会话与账号**：会话列表 / 重命名 / 删除 / 续聊；JWT 登录、管理员创建/停用用户、改角色、重置密码、登录限流。
- **检索调试与黄金集评测**：`/retrieval` 页面展示命中切片原文与三路排名；`eval/run.ts` 支持文档与代码两套黄金集，计算命中率 / MRR / 引用准确率 / 无答案拒答率 / 跨文件题通过率，并与基线对比、阈值不达标时非零退出。

## 功能截图

| 知识库列表（文档 / GitHub 代码库） | 代码知识库详情（仓库面板、commit、文件表） |
|---|---|
| ![知识库列表](docs/screenshots/kb-list.jpg) | ![代码知识库详情](docs/screenshots/kb-code-detail.jpg) |
| **检索调试（路径 / 行号 / 语言 / 符号 / 三路排名）** | **文档知识库（PDF / DOCX 上传与文档表格）** |
| ![检索调试](docs/screenshots/retrieval-debug.jpg) | ![文档知识库](docs/screenshots/kb-doc-detail.jpg) |

## 技术栈

| 层次 | 选型 |
|---|---|
| 后端 | Node.js、Fastify 5、TypeScript（strict ESM）、Zod 4 契约校验、Drizzle ORM + postgres.js、pg-boss v12 队列 |
| Agent / LLM | LangChain.js v1（`createAgent` + `ChatDeepSeek`）、DeepSeek `deepseek-chat`、AI SDK UI Message Stream |
| 检索 / 嵌入 | PostgreSQL 17 + pgvector（HNSW）+ `tsvector` / GIN、RRF(k=60)、SiliconFlow `BAAI/bge-m3`（1024 维）、jieba 中文分词 |
| 代码解析 | `web-tree-sitter@0.20.8` + `tree-sitter-wasms`（TS/TSX/JS/JSX/Python）、`tar-stream` + `node:zlib` 流式解压 |
| 前端 | React 19、Vite、TypeScript、Tailwind CSS v4、shadcn/ui、Vercel AI SDK UI、AI Elements、TanStack Query、zustand、react-router |
| 测试 / 部署 | Vitest（16 个文件 120 个后端用例，Fake Embedding / Fake LLM / 注入假 GitHub client，不访问外网）、Docker Compose + nginx（SSE 关闭缓冲） |

## 架构概览

```mermaid
flowchart LR
  Web["React SPA<br/>AI SDK UI + AI Elements"] -->|"/api（dev: Vite proxy<br/>prod: nginx 反代）"| API["Fastify API<br/>REST + SSE 问答 + JWT"]
  API --> Agent["LangChain createAgent<br/>search_knowledge_base /<br/>read_code_file / find_code_references"]
  Agent --> DS["DeepSeek"]
  API --> PG[("PostgreSQL 17 + pgvector<br/>业务表 / chunks / code_* / citations<br/>HNSW + GIN + pg-boss")]
  Worker["worker 进程<br/>document-ingest / code-repo-sync"] --> PG
  Worker --> SF["SiliconFlow BGE-M3"]
  Worker --> GH["GitHub commit API + codeload tarball"]
  API --> SF
```

- API 与 worker 共用同一镜像与代码，只以启动命令区分；业务数据、向量检索、全文检索与任务队列都在**单个 PostgreSQL** 内，无额外中间件。
- 密钥只在服务端 `.env` 使用：`GITHUB_TOKEN` 仅作为向固定 GitHub 地址发起的 `Authorization` 头，不进入响应、前端产物或日志；仓库与代码失败文案均为脱敏后的安全文案。
- 更完整的同步 / 工具链路图见 [docs/architecture.md](docs/architecture.md)。

## 评测结果（真实 DeepSeek + BGE-M3）

| 数据集 | 规模 | 指标（实测） | 阈值 |
|---|---|---|---|
| 文档黄金集 `eval/golden.jsonl` | 39 题（33 有答案 + 6 无答案） | hit rate@6 **97.0%**、MRR **0.679**、引用准确率 **97.0%**、无答案拒答率 **100%** | hit ≥ 90%、引用 ≥ 90%、拒答 ≥ 80% |
| 代码黄金集 `eval/code-golden.jsonl` | 20 题（13 单文件 + 4 跨文件 + 3 无答案，仓库 `sindresorhus/ky`） | 文件命中率@6 **100%**（17/17）、MRR **0.971**、引用准确率 **100%**、无答案拒答率 **100%**（3/3）、跨文件题 **4/4** 通过 | 文件命中 ≥ 85%、引用 ≥ 85%、拒答 ≥ 80%、跨文件 ≥ 2 题 |

同步性能实测（真实 BGE-M3）：`sindresorhus/ky`（99 个受支持文件 / 808 切片）首次同步 **25.3 秒**内 `ready`；无变化重新同步 1.2 秒且不调用嵌入接口。

```bash
pnpm eval                                                                  # 文档黄金集（需 API 运行 + 文档知识库就绪）
pnpm eval -- --no-chat                                                     # 仅检索指标
pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline
```

## 文档（spec-kit 风格 SDD）

- 项目宪法：[.specify/memory/constitution.md](.specify/memory/constitution.md)
- 001 文档知识库 MVP：[需求规格](specs/001-rag-mvp/spec.md) · [实现计划](specs/001-rag-mvp/plan.md) · [ADR](specs/001-rag-mvp/research.md) · [数据模型](specs/001-rag-mvp/data-model.md) · [API 契约](specs/001-rag-mvp/contracts/openapi.yaml) · [任务拆解](specs/001-rag-mvp/tasks.md) · [快速开始](specs/001-rag-mvp/quickstart.md)
- 002 代码知识库：[需求规格](specs/002-code-kb/spec.md) · [实现计划](specs/002-code-kb/plan.md) · [ADR](specs/002-code-kb/research.md) · [数据模型](specs/002-code-kb/data-model.md) · [任务拆解](specs/002-code-kb/tasks.md)
- [架构说明](docs/architecture.md) · [验收记录](docs/acceptance.md)（SC-001~SC-007、SC-C01~SC-C07、安全与前端体验复查）

## 仓库结构

```
apps/api    Fastify + Drizzle + pgvector + LangChain agent（TypeScript）
apps/web    React + Vite + Tailwind + AI SDK UI / AI Elements（TypeScript）
docs/       架构说明、验收记录、功能截图（docs/screenshots）
specs/      spec-kit 规格文档（001 文档知识库 / 002 代码知识库）
eval/       黄金集与评测脚本（golden.jsonl / code-golden.jsonl / 基线与 run.ts）
```

## 本地启动

```bash
pnpm install
cp .env.example .env      # 填入 JWT_SECRET、DEEPSEEK_API_KEY、SILICONFLOW_API_KEY 等；私有仓库另配只读 GITHUB_TOKEN
docker compose up -d db   # 或本机 PostgreSQL 17 + pgvector
pnpm db:migrate && pnpm db:seed-admin
pnpm dev                  # API :3000 + worker + Web :5173
```

打开 http://localhost:5173 ，用 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 登录。代码知识库创建与评测步骤、可选环境变量（`GITHUB_TOKEN`、`CODE_MAX_*`、`AGENT_MAX_CODE_READS`、`AGENT_RECURSION_LIMIT` 等）见 [quickstart.md](specs/001-rag-mvp/quickstart.md)。

## 生产部署（Docker Compose）

```bash
docker compose --profile prod up -d --build
```

- `web`（nginx，80 端口）托管前端并反向代理 `/api`（SSE 关闭缓冲）；`api` 启动时自动迁移并初始化管理员；`worker` 消费 `document-ingest` 与 `code-repo-sync` 队列；`db` 与上传文件分别挂载具名卷。

## 质量门禁

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## 关键设计取舍

- **代码知识库用 tarball 快照 + 内容哈希增量**：不依赖 git 二进制、不落盘，增量同步可精确跳过未变文件；一知识库绑定一个仓库，避免多仓库路径冲突。
- **不做完整调用图 / LSP，而是「符号表 + import 解析 + 精简 Agent 工具」**：`code_symbols` 支持定义精确查找，`read_code_file` / `find_code_references` 让模型按需补全跨文件上下文，用较小复杂度覆盖“在哪定义、被谁调用”类问题。
- **复用 BGE-M3，先加检索信号而非换模型**：代码切片标题包含文件/语言/符号，`tsvector` 做标识符拆分，并增加符号名精确命中加权；是否引入代码专用嵌入模型由黄金集评测结果决定（当前 100% 文件命中）。

## 实现记录

<details>
<summary>按阶段展开（T001–T143，含测试与实测数据）</summary>

- **M1 初始化**（T001–T015）：workspace、docker-compose（pgvector）、Fastify 骨架与统一错误响应、`/api/health`、Drizzle schema 与迁移（HNSW/GIN）、种子管理员、JWT 鉴权、测试设施、Vite + React + Tailwind 前端骨架。
- **US1 登录与用户管理**（T016–T020）：登录 / `/auth/me` / 登录限流、管理员用户管理接口、前端登录页与路由守卫、用户管理页。
- **US2 知识库与文档入库**（T021–T032）：知识库 CRUD（含计数聚合）、PDF/DOCX 上传校验与去重、pg-boss 异步入库 worker（解析 → 标题感知切分 → BGE-M3 嵌入 → chunks + jieba 全文索引）、状态机与超时巡检、重试/重新处理/删除/下载、前端知识库列表与详情页。
- **US3 对话与检索**（T033–T042）：混合检索（pgvector top20 + jieba 全文 top20 + RRF）、LangChain v1 `createAgent` + `search_knowledge_base` + `ChatDeepSeek` 流式问答、引用注册表 + `data-citations` + 消息/引用/token 落库、无 ready 文档固定提示、无引用剥离 `[n]`、检索次数上限；前端对话页（AI Elements 对话/工具/来源组件、行内引用与来源面板、停止生成/失败重试/自动滚动）；后续改造为默认检索全部知识库，移除手动选择器。
- **US4 会话历史**（T043–T045）：会话列表/详情/重命名/删除（仅本人、按最近更新倒序）、历史消息经 `data-citations` 恢复引用渲染、续聊追加、移动端历史入口。
- **US5 检索调试与质量回归**（T046–T048）：文档黄金集（33 + 6 题）与 `eval/run.ts`；修复引用口径（仅实际 `[n]`）与收紧无答案提示；前端 `/retrieval` 检索调试页；基线实测 hit 100% → 当前回归 97.0%。
- **Polish 与部署**（T049–T055）：全局 ErrorBoundary、空状态/骨架/移动端/a11y、生产 Dockerfile / nginx / compose prod profile、安全复查（日志脱敏、上传路径隔离、上游错误不外泄）。
- **代码知识库 002-code-kb**（T101–T143）：GitHub 仓库同步（tarball 快照、内容哈希增量、状态与文件列表、失败安全文案与重试）、`web-tree-sitter` 切分与符号/import 索引、代码元数据检索（标识符分词 + 符号精确命中加权 + RRF）、引用快照带行号、`read_code_file` / `find_code_references` 工具与预算、前端代码知识库创建/详情/同步/引用/工具卡片展示、代码黄金集评测与基线、安全复查与验收记录。
- **代码问答稳定性修复**：多次代码工具调用触发 LangGraph 默认 8 步上限 → `AGENT_RECURSION_LIMIT` 默认提高到 24，递归超限改为明确提示“分析步骤超出上限，请缩小问题范围或稍后重试”，并补充上游错误日志与提示词约束。

</details>
