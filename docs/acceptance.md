# 验收记录（T053 / T050 / T051）

**日期**: 2026-12-30 | **环境**: 本地 macOS（Node v25.9.0、pnpm 10.34.10、本机 PostgreSQL 17 + pgvector），**无 Docker CLI**
**依据**: [spec.md](../specs/001-rag-mvp/spec.md) 的 Success Criteria 与 [quickstart.md](../specs/001-rag-mvp/quickstart.md)

## 成功标准逐条核对

| 编号 | 标准 | 结果 | 证据 / 说明 |
|---|---|---|---|
| SC-001 | 新成员 10 分钟内完成“上传 PDF+DOCX → 带引用回答” | ✅ 通过（走查） | 浏览器走查：管理员登录 → 创建知识库 → 上传 PDF 与 DOCX（自动入库，轮询变 ready）→ 对话页选择知识库提问 → 流式回答带 `[n]` 与来源面板。整条链路单次走查在数分钟内完成；无独立计时脚本。 |
| SC-002 | 20 页内文本 PDF / DOCX 入库 P95 ≤ 3 分钟 | ✅ 通过（样点） | 真实 BGE-M3：25 页《具体需求文档.pdf》（25 切片）从上传响应到 `ready` 共 **3.3 秒**（上传接口 72.5 ms）；小型 PDF/DOCX 入库均为秒级。未做多份文档 P95 统计，但余量极大。 |
| SC-003 | 黄金集（≥30 题）hit rate@6 ≥ 90%，引用准确率 ≥ 90% | ✅ 通过 | `pnpm eval`（真实 DeepSeek + BGE-M3）：hit rate@6 **100%**（33/33）、引用准确率 **97.0%**（32/33，仅 q31 引用页未命中预期来源）、MRR 0.709；基线写入 `eval/baseline.json`，脚本阈值 exit 0。 |
| SC-004 | ≥5 条无答案问题中 ≥80% 明确未找到且无引用 | ✅ 通过 | 6 条无答案问题拒答率 **100%**（6/6）：回复固定句且无 `citations`、无 `[n]`（US5 修复：仅下发实际引用的来源 + 收紧系统提示）。 |
| SC-005 | 检索 P95 ≤ 500ms（切片 ≤ 2 万）；首 token P95 ≤ 5s | ✅ 通过（样点） | 检索 20 次（真实 BGE-M3 + 混合检索 + RRF，top6）：P50 142.9ms、P95 290.1ms、最大 397.8ms；首 token 3 次真实 DeepSeek 对话：1121 / 1171 / 1074ms（均值 1122ms）。样点基于本地 dev 库（30 切片），非 2 万切片压力测试。 |
| SC-006 | 核心管线自动化测试本地一条命令全部通过 | ✅ 通过 | `pnpm test`：12 个测试文件、80 个用例全部通过（Fake Embedding / Fake LLM，不发外部请求）；`pnpm lint`、`pnpm typecheck`、`pnpm build` 同时通过。 |
| SC-007 | 生产模式 `docker compose up` 冷启动 60 秒内可登录 | ⚠️ 未实测 | 本机无 Docker CLI，无法构建/启动容器。已静态核对：`apps/api/Dockerfile`（多阶段、仅生产依赖、非 root）、`apps/web/Dockerfile` + `nginx.conf`（SPA + `/api` 反代 + SSE 关缓冲 + 55m 上传上限）、`docker-compose.yml` 的 prod profile（db 健康检查 → api 迁移+种子管理员+启动 → api 健康检查 → worker/web）、`.dockerignore`（排除 `.env`/`data`）。需在具备 Docker 的环境执行 `docker compose --profile prod up -d --build` 后补测。 |

说明：
- “样点”表示按可复现方式采集了真实请求耗时，但样本量不足以构成严格统计意义上的 P95；正式验收建议在目标数据规模（≤2 万切片）下重复测量。
- 黄金集实测命令：`pnpm eval`（需 `pnpm dev` 运行中）；详细指标见 `eval/baseline.json`。

## T050 安全复查

| 检查项 | 结论 | 处置 |
|---|---|---|
| 密钥未进前端产物 | ✅ | `vite build` 输出（`apps/web/dist`）中不含 `DEEPSEEK_API_KEY` / `SILICONFLOW_API_KEY` / `JWT_SECRET` / `ADMIN_PASSWORD` 或 `sk-` 形态密钥；`apps/web/src` 无 `import.meta.env` / `process.env` 引用；`.env`、`data/` 已在 `.gitignore` 与 `.dockerignore` 中排除。 |
| 日志脱敏 | ✅ | Fastify 日志配置 `redact`：`req.headers.authorization`、`req.headers.cookie`、`password`、`*.password`、`apiKey`、`*.apiKey`；登录失败统一 401 文案不区分账号是否存在；请求日志不记录文档全文。worker 仅记录 `documentId` 与错误对象，错误对象不含 API Key。 |
| 上传路径不与用户输入直接拼接 | ✅ | 落盘路径固定为 `${kbId}/${randomUUID()}.${ext}`（`ext` 仅允许 `pdf`/`docx`）；原始文件名经 `sanitizeFilename`（`path.basename` + 去控制字符 + 截断 200 字符）仅用于展示；上传同时校验扩展名、声明 MIME、文件魔数与 50MB 上限，并按 SHA-256 同库去重。 |
| 错误信息不泄露内部细节 | ✅（已修复） | 修复：文档入库失败时 `EmbeddingUpstreamError` 的原始信息（上游响应体片段、环境变量名如 `SILICONFLOW_API_KEY`）此前会写入 `documents.errorMessage` 并展示给前端；现统一映射为“嵌入服务暂时不可用，请稍后重试”，原始错误仅进服务端日志（`processIngestJob` 的 `logger.error`）。聊天上游错误已由 `friendlyError` 映射为通用文案；未捕获异常统一返回“服务器内部错误”。 |
| 其他 | ✅ | 登录接口限流 10 次/分钟/IP；JWT 密钥强制 ≥16 字符；`@fastify/helmet` 安全头；CORS 白名单来自 `CORS_ORIGIN`；生产镜像非 root 用户运行。 |

## T051 前端体验复查

| 检查项 | 结论 | 说明 |
|---|---|---|
| 空状态 | ✅ | 知识库列表（引导创建）、文档列表、对话页（品牌标识 + 引导语）、检索页初始提示与无结果提示、用户列表“暂无用户”。 |
| 加载骨架 | ✅ | 知识库卡片、文档表格、用户表格、检索结果均使用 Skeleton 占位。 |
| 错误边界 | ✅（已补充） | 新增 `apps/web/src/components/error-boundary.tsx`，在 `main.tsx` 包裹 `<App />`，渲染异常时展示降级页（重试 / 返回首页），避免白屏。 |
| 移动端基本可用 | ✅ | 对话页侧栏在 `<md` 折叠为顶部“历史/更多”下拉；AppLayout 导航横向可滚动、窄屏隐藏用户名与后台角色标签；标题区 `flex-wrap`；表格容器 `overflow-x-auto`。375px 宽度走查通过（US4/Claude 风格改造阶段已实测）。 |
| a11y 基础 | ✅（已补充） | 图标按钮均有 `aria-label`（知识库重命名/删除、文档上传/重试/下载/删除、会话操作、退出登录、引用跳转等）；补齐：对话输入框 `aria-label="输入问题"`、用户表角色选择与操作按钮（含用户名上下文）、用户表与文档表 `sr-only` 标题；登录错误使用 `role="alert"`；上传区支持键盘 Enter/Space。 |
