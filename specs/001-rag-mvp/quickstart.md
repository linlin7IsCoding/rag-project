# Quickstart: RAG 知识库问答系统 MVP

**Feature**: 001-rag-mvp | **Date**: 2026-12-30
> 本文件描述环境准备、启动与验证步骤。实现已完成（Phase 8），以下命令均可直接使用；验收结果见 [docs/acceptance.md](../../docs/acceptance.md)。

## 前置条件

- Node.js 24 LTS（本机实测 Node 25 也可）；pnpm 10（`npm install -g pnpm@10`）
- 数据库二选一：
  - Docker Desktop（提供 `pgvector/pgvector:pg17` 数据库）；或
  - 本机 PostgreSQL 17 + pgvector 扩展（无需 Docker；需以超级用户在该库中预先执行 `CREATE EXTENSION IF NOT EXISTS vector;`，因为普通角色无权创建扩展）
- DeepSeek API Key（https://platform.deepseek.com）
- SiliconFlow API Key（https://siliconflow.cn ，用于 `BAAI/bge-m3` 嵌入）

## 环境变量

复制 `.env.example` 为 `.env`：

```bash
cp .env.example .env
```

必填项：

| 变量 | 示例 | 说明 |
|---|---|---|
| `DATABASE_URL` | `postgres://rag:rag@localhost:5432/rag` | 与 docker-compose 中一致 |
| `DATABASE_URL_TEST` | `postgres://rag:rag@localhost:5432/rag_test` | 测试库（`pnpm test:setup` 创建） |
| `JWT_SECRET` | 随机 32+ 字符 | `openssl rand -hex 32` |
| `DEEPSEEK_API_KEY` | `sk-...` | DeepSeek |
| `SILICONFLOW_API_KEY` | `sk-...` | SiliconFlow |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@example.com` / 强密码 | 种子管理员 |

其余可选项（端口、模型名、chunk 参数、检索 topK 等）见 `.env.example` 注释与 plan.md。

代码知识库（002-code-kb）相关可选变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `GITHUB_TOKEN` | 空 | 仅服务端使用的只读 GitHub token（可访问私有仓库、避免匿名限流）；不填时只能同步公开仓库 |
| `GITHUB_API_BASE_URL` / `GITHUB_TARBALL_BASE_URL` | `https://api.github.com` / `https://codeload.github.com` | 测试或 GitHub Enterprise 代理时可覆盖（仅测试使用，生产保持默认） |
| `CODE_MAX_FILES` / `CODE_MAX_TOTAL_BYTES` / `CODE_MAX_TARBALL_BYTES` / `CODE_MAX_FILE_BYTES` | 1000 / 20MB / 100MB / 200KB | 仓库同步与单文件上限 |
| `CODE_READ_MAX_LINES` / `AGENT_MAX_CODE_READS` | 200 / 4 | `read_code_file` 单次最大行数与代码工具共享调用预算 |
| `AGENT_MAX_SEARCH_CALLS` / `AGENT_RECURSION_LIMIT` | 2 / 24 | Agent 单轮检索次数上限与 LangGraph 最大步数（代码问答多步工具调用需要更高步数上限） |

## 启动（开发模式）

```bash
pnpm install

# 1. 启动数据库（二选一）
docker compose up -d db
# 或使用本机 PostgreSQL（需已存在角色 rag/密码 rag 与库 rag、rag_test，并由超级用户执行过 CREATE EXTENSION IF NOT EXISTS vector;）

# 2. 建表与索引（含 vector 扩展、HNSW/GIN）
pnpm db:migrate

# 3. 初始化管理员
pnpm db:seed-admin

# 4. 同时启动 API(3000)、入库 worker 与 Web(5173)
pnpm dev
```

打开 http://localhost:5173 ，用 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 登录。

> `pnpm dev` 会并行运行：`apps/api`（`tsx watch src/server.ts`）、`apps/api` worker（`tsx watch src/worker.ts`）、`apps/web`（`vite`）。

## 验证步骤（对应 spec 的验收与成功标准）

1. **登录与用户**（US1）：管理员登录成功；在「用户管理」创建一个 member 账号；用 member 登录并访问 `/admin/users` 应被拒绝。
2. **知识库与入库**（US2）：创建知识库「测试库」→ 上传一份文本型 PDF 和一份 DOCX → 观察状态 `pending → processing → ready`，切片数 > 0；再上传同一文件应提示已存在；上传 `.txt` 应被拒绝。
3. **问答与引用**（US3）：进入「对话」，无需选择知识库（默认检索全部知识库），提问文档中明确存在的问题 → 观察流式回答、`[n]` 引用标注与来源面板；再问一个文档中不存在的问题 → 应明确回答未找到且无引用。
4. **会话历史**（US4）：刷新页面 → 侧栏出现该会话，点开可看到完整消息与引用；重命名、删除正常。
5. **检索调试与评测**（US5）：打开「检索调试」输入查询（默认检索全部知识库）查看三路排名；运行 `pnpm eval` 查看 hit rate@K、MRR、引用准确率与无答案拒答率。评测默认使用黄金集 `eval/golden.jsonl`（面向知识库「测试文档」+《具体需求文档.pdf》），运行前需先 `pnpm dev` 启动 API 并完成文档入库；常用参数：`pnpm eval -- --no-chat`（仅检索指标）、`--limit 3`（抽样前 3 题，不做阈值判定）、`--update-baseline`（将本次结果写入 `eval/baseline.json`）。
6. **代码知识库**（002-code-kb）：进入「知识库」→「新建知识库」选择类型「代码知识库（GitHub 仓库）」，填写仓库地址（如 `https://github.com/sindresorhus/ky`）与可选分支/提交 → 创建后在详情页观察 `等待同步 → 同步中 → 已就绪`，仓库面板显示 commit、文件数与切片数，下方文件表格列出路径/状态/切片数/行数/大小；点击「重新同步」无变化时不会重新嵌入；失败时显示安全文案并可「重试同步」；代码知识库不支持上传文档与逐文件重处理。随后在「检索调试」查询代码问题（默认全部知识库，展示路径、行号、语言与符号徽标），在「对话」直接询问“某函数在哪定义、被谁调用”（默认检索全部知识库，含代码库），观察 `find_code_references` / `read_code_file` 工具卡片与带 `路径:行号范围` 的引用卡片。
7. **代码评测**：创建名为「ky 代码库」的代码知识库（仓库 `https://github.com/sindresorhus/ky`）并等待就绪，然后运行 `pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline`；`--no-chat` 只跑检索指标。阈值与指标说明见 README「代码知识库评测」。
8. **质量门禁**：`pnpm lint && pnpm typecheck && pnpm test` 全部通过。

## 测试

```bash
docker compose up -d db
pnpm test:setup          # 创建 rag_test 库并迁移
pnpm test                # vitest（默认使用 Fake Embedding / Fake LLM，不发外部请求）
```

## 生产部署（单机）

```bash
# 需先在 .env 配置 JWT_SECRET、ADMIN_EMAIL、ADMIN_PASSWORD、DEEPSEEK_API_KEY、SILICONFLOW_API_KEY
docker compose --profile prod up -d --build
```

- 访问 http://localhost （`web` 容器 nginx 80 端口）：托管前端静态资源，并把 `/api` 反向代理到 `api` 容器（SSE 已关闭缓冲）。
- `api` 启动时自动执行：迁移（`dist/db/migrate.js`）→ 按 `ADMIN_EMAIL`/`ADMIN_PASSWORD` 初始化或重置管理员（`dist/db/seed-admin.js`）→ 启动 API（`dist/server.js`）。
- `api` 与 `worker` 共用同一镜像（`apps/api/Dockerfile`，多阶段构建、仅含生产依赖、非 root 运行）、不同入口命令；`db` 数据挂载具名卷 `rag_pgdata`，上传文件挂载具名卷 `rag_uploads`（容器内 `/data/uploads`）。
- 手动迁移/重置管理员：
  ```bash
  docker compose exec api node apps/api/dist/db/migrate.js
  docker compose exec api node apps/api/dist/db/seed-admin.js
  ```
- 镜像构建依赖仓库根上下文（`.dockerignore` 已排除 `.env`、`data/`、`node_modules`、`dist` 等）。

## 常见问题

- **嵌入/LLM 报 401/402**：检查对应 API Key 与账户余额；`LLM_PROVIDER=fake` / `EMBEDDING_PROVIDER=fake` 可在无 Key 时跑通流程（回答为固定占位内容，仅用于开发）。
- **PDF 入库失败提示“未提取到文本”**：该 PDF 可能是扫描件（无文字层），本期不支持 OCR。
- **中文检索效果差**：确认切片入库时已写入 `content_tsv`（`SELECT count(*) FROM chunks WHERE content_tsv IS NULL OR content_tsv = ''::tsvector` 应为 0）。
- **改了 `EMBEDDING_MODEL` 后检索无结果**：不同模型的向量不兼容，需对该知识库所有文档执行重新处理（更换维度还需新迁移重建列与索引）。
- **端口被占用**：修改 `.env` 的 `PORT` 与 `vite.config.ts` 代理目标。
- **代码知识库同步失败提示“仓库不存在或无权访问”**：确认地址为 `https://github.com/owner/repo` 根地址且仓库存在；私有仓库需在 `.env` 配置有读取权限的 `GITHUB_TOKEN` 后重试同步（`GITHUB_TOKEN` 仅在服务端使用，不会返回前端或写入日志）。
- **代码知识库提示“GitHub 请求受限”**：匿名访问 GitHub API 有频率限制，配置 `GITHUB_TOKEN` 后重试；tarball 下载走 codeload 不占 REST 配额。
- **代码知识库提示“仓库超出大小或文件数量上限”**：仓库超过 `CODE_MAX_FILES`（默认 1000）、`CODE_MAX_TOTAL_BYTES`（20MB）或 `CODE_MAX_TARBALL_BYTES`（100MB），可在 `.env` 调整后重试。
