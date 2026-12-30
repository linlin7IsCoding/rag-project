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

## 仓库结构

```
apps/api    Fastify + Drizzle + pgvector + LangChain agent（TypeScript）
apps/web    React + Vite + Tailwind + AI SDK UI / AI Elements（TypeScript）
specs/      spec-kit 规格文档
.specify/   项目宪法
eval/       黄金问答集与评测脚本（US5 阶段）
```

## 当前进度

- **M1 初始化完成**（tasks T001–T015）：workspace、docker-compose（pgvector）、Fastify 骨架与统一错误响应、`/api/health`、Drizzle schema 与迁移（HNSW/GIN 索引）、种子管理员、JWT 鉴权插件、测试设施、Vite + React + Tailwind 前端骨架。
- **US1 登录与用户管理完成**（T016–T020）：登录/`/auth/me`/登录限流、管理员用户管理接口、13 个接口测试、前端登录页与路由守卫、用户管理页（新建/停用启用/改角色/重置密码）。
- **US2 知识库与文档入库完成**（T021–T032）：知识库 CRUD（含文档数聚合）、PDF/DOCX 上传校验与去重（SHA-256）、pg-boss 异步入库 worker（解析 → 标题感知切分 → SiliconFlow BGE-M3 嵌入 → chunks 写入 + jieba 全文索引）、状态机与超时巡检、重试/重新处理/删除/下载接口、54 个后端测试、前端知识库列表页与详情页（拖拽上传、状态轮询、重试/删除/下载）。
- 下一步：US3 对话与检索（T033 起），见 tasks.md。

## 本地启动（摘要）

```bash
pnpm install
cp .env.example .env      # 填入 JWT_SECRET、DEEPSEEK_API_KEY、SILICONFLOW_API_KEY 等
docker compose up -d db   # 或本机 Postgres 17 + pgvector
pnpm db:migrate && pnpm db:seed-admin
pnpm dev                  # API :3000 + 入库 worker + Web :5173
```

详见 [quickstart.md](specs/001-rag-mvp/quickstart.md)。

## 质量门禁

```bash
pnpm lint && pnpm typecheck && pnpm test
```
