# RAG 知识库问答系统

团队内部 RAG 知识库问答：Node.js (Fastify) + LangChain.js Agent 后端，React + AI Elements 前端，DeepSeek 生成，PostgreSQL (pgvector) 存储，SiliconFlow `BAAI/bge-m3` 向量化。按 spec-kit 风格 SDD 流程开发：先规格后实现。

## 文档（唯一事实来源）

- [项目宪法](.specify/memory/constitution.md)
- [需求规格](specs/001-rag-mvp/spec.md)
- [实现计划](specs/001-rag-mvp/plan.md)
- [技术决策 ADR](specs/001-rag-mvp/research.md)
- [数据模型](specs/001-rag-mvp/data-model.md)
- [API 契约](specs/001-rag-mvp/contracts/openapi.yaml)
- [任务拆解](specs/001-rag-mvp/tasks.md)
- [快速开始](specs/001-rag-mvp/quickstart.md)
- [架构说明](docs/architecture.md)
- [验收记录](docs/acceptance.md)（SC-001~SC-007、代码知识库 SC-C01~SC-C07、安全复查、前端体验复查）
- 代码知识库（002-code-kb）：[需求规格](specs/002-code-kb/spec.md) · [实现计划](specs/002-code-kb/plan.md) · [ADR](specs/002-code-kb/research.md) · [数据模型](specs/002-code-kb/data-model.md) · [任务拆解](specs/002-code-kb/tasks.md)

## 仓库结构

```
apps/api    Fastify + Drizzle + pgvector + LangChain agent（TypeScript）
apps/web    React + Vite + Tailwind + AI SDK UI / AI Elements（TypeScript）
docs/       架构说明与验收记录
specs/      spec-kit 规格文档
.specify/   项目宪法
eval/       黄金问答集与评测脚本（文档 golden.jsonl / 代码 code-golden.jsonl 与基线）
```

## 当前进度

- **M1 初始化完成**（tasks T001–T015）：workspace、docker-compose（pgvector）、Fastify 骨架与统一错误响应、`/api/health`、Drizzle schema 与迁移（HNSW/GIN 索引）、种子管理员、JWT 鉴权插件、测试设施、Vite + React + Tailwind 前端骨架。
- **US1 登录与用户管理完成**（T016–T020）：登录/`/auth/me`/登录限流、管理员用户管理接口、13 个接口测试、前端登录页与路由守卫、用户管理页（新建/停用启用/改角色/重置密码）。
- **US2 知识库与文档入库完成**（T021–T032）：知识库 CRUD（含文档数聚合）、PDF/DOCX 上传校验与去重（SHA-256）、pg-boss 异步入库 worker（解析 → 标题感知切分 → SiliconFlow BGE-M3 嵌入 → chunks 写入 + jieba 全文索引）、状态机与超时巡检、重试/重新处理/删除/下载接口、54 个后端测试、前端知识库列表页与详情页（拖拽上传、状态轮询、重试/删除/下载）。
- **US3 对话与检索完成**（T033–T042）：混合检索（pgvector 稠密 top20 + jieba 全文 top20 + RRF 融合，`/api/retrieval/search` 调试接口）、LangChain v1 `createAgent` + `search_knowledge_base` 工具 + `ChatDeepSeek` 流式问答（`POST /api/chat`，AI SDK UI Message Stream）、引用注册表（按切片去重、全局编号）+ `data-citations` 下发 + 消息/引用快照/token 用量落库、无 ready 文档固定提示、无引用剥离 `[n]`、检索次数上限、中断/错误状态持久化；71 个后端测试；前端对话页（AI Elements 对话/消息/工具/来源组件、知识库多选、`useChat` 流式渲染、行内引用悬浮卡片与来源抽屉、停止生成/失败重试/自动滚动）。
- **US4 会话历史管理完成**（T043–T045）：会话接口 `GET /api/conversations`（仅本人、按最近更新倒序）、`GET /api/conversations/:conversationId`（消息 + 引用快照）、`PATCH` 重命名、`DELETE`（级联清理；非本人一律 404）；79 个后端测试；前端会话侧栏（历史列表、新建对话、重命名对话框、删除确认、移动端“历史”下拉）、`/chat/:conversationId` 路由同步、历史消息经 `setMessages` 注入并复用 `data-citations` 引用渲染、续聊追加到同一会话、流结束后刷新侧栏与详情。
- **US5 检索调试与质量回归完成**（T046–T048）：黄金集 `eval/golden.jsonl`（33 有答案 + 6 无答案，面向知识库「测试文档」的《具体需求文档.pdf》）、评测脚本 `eval/run.ts`（`pnpm eval`：hit rate@K、MRR、引用准确率、无答案拒答率，与 `eval/baseline.json` 对比，支持 `--no-chat`/`--limit`/`--only`/`--update-baseline`，自动清理临时会话）；修复引用口径（仅下发/持久化回答实际 `[n]` 引用的来源）并收紧系统提示（资料无关或不足时只回复固定“未找到”、不引用任何资料），使无答案问题不产生引用（SC-004）；前端「检索调试」页 `/retrieval`（查询 + 知识库多选 + TopK + 结果卡片展示原文与三路排名）及顶部导航/对话侧栏入口；80 个后端测试；黄金集实测（DeepSeek + BGE-M3）：hit rate@6 100%（33/33）、MRR 0.709、引用准确率 97.0%、无答案拒答率 100%（6/6），基线已写入 `eval/baseline.json`。
- **代码知识库完成（002-code-kb，T101–T143）**：知识库新增 `type='code'`（填写 GitHub 仓库地址 + 可选 ref，不做本地上传）；服务端异步任务拉取该 commit 的 tarball 快照（流式限额、条目防路径穿越），按 `sha256(path + 内容)` 增量更新——未变文件不重嵌入，删除/新增/修改文件精确同步；`web-tree-sitter`（WASM，TS/TSX/JS/JSX/Python）按顶层声明/类方法/模块切块并落库 `code_symbols`/`code_imports`（相对 import 解析），不支持或解析失败时降级按行窗口切分；复用 `documents`/`chunks`/`citations` 与 BGE-M3；新增 `POST /api/knowledge-bases/:kbId/sync`（202/400/409）与同步状态/文件列表；代码切片 `tsvector` 采用 jieba + 标识符驼峰/下划线/数字拆分，检索侧新增“符号名精确命中”信号（权重 3×）与 dense/sparse 一起做 RRF；检索结果与引用快照新增 `sourceType/startLine/endLine/language/symbolName/symbolKind`；Agent 在所选知识库含已就绪代码文件时额外获得 `read_code_file`（按行读取/大纲/截断/多库歧义候选）与 `find_code_references`（定义 + 词边界使用位置，±2 行上下文），共享 `AGENT_MAX_CODE_READS` 预算并追加代码场景提示，引用口径仍为仅实际 `[n]`；前端知识库列表/详情支持创建代码库、仓库面板、同步/失败重试、文件表格（无上传与逐文件操作），检索调试与对话引用展示路径+行号+符号，工具卡片显示读取代码/查找引用状态；`eval/code-golden.jsonl`（20 题：13 单文件 + 4 跨文件 + 3 无答案）与 `eval/code-baseline.json`，`eval/run.ts` 支持代码口径指标与 `crossFilePassRate`；115 个后端测试；导航走查真实仓库（sindresorhus/ky，99 文件/808 切片首次同步 25.3s；slugify 增量重同步 1.2s 且 0 嵌入）；代码黄金集实测：文件命中率@6 100%（17/17）、MRR 0.971、引用准确率 100%、无答案拒答率 100%（3/3）、跨文件题 4/4 通过，基线已写入 `eval/code-baseline.json`，001 文档黄金集回归通过。
- **Polish & Cross-Cutting 完成**（T049–T055）：`docs/architecture.md`（架构与流程图）与 `docs/acceptance.md`（SC-001~SC-007 验收记录）；安全复查（前端产物无密钥、日志脱敏、上传路径不含用户输入、入库上游错误不再回显内部细节）；前端体验（全局 ErrorBoundary、空状态/骨架/移动端/a11y 补齐）；生产部署（`apps/api/Dockerfile`、`apps/web/Dockerfile` + `nginx.conf`、`docker-compose.yml` prod profile、`.dockerignore`；本机无 Docker，SC-007 待有 Docker 环境实测）；质量门禁与 Constitution Check 通过，spec 状态更新为 Implemented。

## 本地启动（摘要）

```bash
pnpm install
cp .env.example .env      # 填入 JWT_SECRET、DEEPSEEK_API_KEY、SILICONFLOW_API_KEY 等
docker compose up -d db   # 或本机 Postgres 17 + pgvector
pnpm db:migrate && pnpm db:seed-admin
pnpm dev                  # API :3000 + 入库 worker + Web :5173
```

详见 [quickstart.md](specs/001-rag-mvp/quickstart.md)。

## 生产部署（Docker Compose）

```bash
# .env 中配置 JWT_SECRET、ADMIN_EMAIL、ADMIN_PASSWORD、DEEPSEEK_API_KEY、SILICONFLOW_API_KEY
docker compose --profile prod up -d --build
```

- `web`（nginx，80 端口）托管前端并反向代理 `/api`（SSE 关闭缓冲）；`api` 启动时自动迁移并初始化管理员；`worker` 消费入库任务；`db` 与上传文件分别挂载具名卷。
- 镜像构建上下文为仓库根目录（见 `.dockerignore`）；细节与手动命令见 [quickstart.md](specs/001-rag-mvp/quickstart.md#生产部署单机)。

## 评测（US5）

```bash
pnpm eval                      # 全量检索 + 问答评测，与 eval/baseline.json 对比
pnpm eval -- --no-chat         # 仅检索指标（hit rate@K / MRR），较快
pnpm eval -- --limit 3         # 抽样前 3 题（不做阈值判定）
pnpm eval -- --update-baseline # 将本次结果写入 eval/baseline.json
```

需要 API 正在运行（`pnpm dev`），且黄金集所需知识库（默认「测试文档」及《具体需求文档.pdf》）已入库就绪；账号默认读取 `.env` 的 `ADMIN_EMAIL` / `ADMIN_PASSWORD`。

### 代码知识库评测（002-code-kb）

```bash
# 先在界面创建名为「ky 代码库」的代码知识库，仓库地址 https://github.com/sindresorhus/ky，等待状态变为已就绪
pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline
pnpm eval -- --golden eval/code-golden.jsonl --no-chat   # 仅检索指标（文件命中率 / MRR）
```

- 代码黄金集字段：`expected_files`、`expected_symbols`、`answer_keywords`、`cross_file`（无答案题 `answerable:false`）。
- 指标：文件命中率@K（检索 topK 含预期文件）、MRR、引用准确率（实际引用命中预期文件且行号落在文件真实行数内）、无答案拒答率、跨文件题通过率（预期文件被检索或引用命中且回答包含全部 `answer_keywords`）。
- 阈值（SC-C03）：文件命中率 ≥ 85%、引用准确率 ≥ 85%、拒答率 ≥ 80%、跨文件 ≥ 2 题通过；黄金集需 ≥15 题（≥3 跨文件、≥2 无答案）。
- 最新基线（`eval/code-baseline.json`）：文件命中率 100%（17/17）、MRR 0.971、引用准确率 100%、拒答率 100%（3/3）、跨文件 4/4。

## 质量门禁

```bash
pnpm lint && pnpm typecheck && pnpm test
```
