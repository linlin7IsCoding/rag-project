# 验收记录（T053 / T050 / T051）

**日期**: 2026-12-30 | **环境**: 本地 macOS（Node v25.9.0、pnpm 10.34.10、本机 PostgreSQL 17 + pgvector），**无 Docker CLI**
**依据**: [spec.md](../specs/001-rag-mvp/spec.md) 的 Success Criteria 与 [quickstart.md](../specs/001-rag-mvp/quickstart.md)

## 成功标准逐条核对

| 编号 | 标准 | 结果 | 证据 / 说明 |
|---|---|---|---|
| SC-001 | 新成员 10 分钟内完成“上传 PDF+DOCX → 带引用回答” | ✅ 通过（走查） | 浏览器走查：管理员登录 → 创建知识库 → 上传 PDF 与 DOCX（自动入库，轮询变 ready）→ 对话页直接提问（默认检索全部知识库，无需手动选择）→ 流式回答带 `[n]` 与来源面板。整条链路单次走查在数分钟内完成；无独立计时脚本。 |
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


---

# 代码知识库验收记录（002-code-kb，T142 / T140 / T141）

**日期**: 2026-12-31 | **环境**: 同 001（本地 macOS Node v25.9.0、pnpm 10.34.10、本机 PostgreSQL 17 + pgvector；真实 DeepSeek + SiliconFlow BGE-M3；GitHub 匿名访问，`GITHUB_TOKEN` 未配置）
**依据**: [002-code-kb/spec.md](../specs/002-code-kb/spec.md) 的 SC-C01～SC-C07 与 [plan.md](../specs/002-code-kb/plan.md)

## 成功标准逐条核对

| 编号 | 标准 | 结果 | 证据 / 说明 |
|---|---|---|---|
| SC-C01 | 接入 ≤500 文件、≤5MB 的 GitHub 仓库（真实 BGE-M3），从创建到首次同步 `ready` ≤ 5 分钟；状态变化对用户可见 | ✅ 通过 | 真实仓库 `https://github.com/sindresorhus/ky`（commit `1feef4d`，99 个受支持代码文件、808 切片）：创建 → worker 拉取 tarball、解析、切分、BGE-M3 嵌入并写入全部切片耗时 **25.3 秒**；在前端详情页观察到仓库面板与文件表格（路径/状态/切片数/行数/大小），创建后列表/详情轮询每 2 秒刷新状态。 |
| SC-C02 | 仓库无变化时再次同步不调用嵌入接口；有新提交时仅对变更文件重新嵌入 | ✅ 通过（实测 + 自动化） | 实测：`sindresorhus/slugify` 同步 ready 后点击「重新同步」，worker 日志 `processed: 0, skipped: 4, durationMs: 1198`（无文件变更，不触发嵌入）；自动化：`apps/api/tests/code-sync.test.ts` 用计数 embedder 断言无变化再次同步调用 0 次、修改/新增文件仅嵌入对应文件、删除文件级联清除切片/符号/import。 |
| SC-C03 | 代码黄金集（≥15 题）：文件命中率@6 ≥ 85%，引用准确率 ≥ 85%，无答案拒答率 ≥ 80%；跨文件题（≥3）中 ≥ 2 题经工具链答对 | ✅ 通过 | `eval/code-golden.jsonl` 共 **20 题**（13 单文件 + 4 跨文件 + 3 无答案，预期文件/符号/关键词齐备）；`pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline`（真实 DeepSeek + BGE-M3）：文件命中率@6 **100%**（17/17）、MRR **0.971**、引用准确率 **100%**、无答案拒答率 **100%**（3/3）、跨文件题 **4/4** 通过，退出码 0，基线写入 `eval/code-baseline.json`。调优记录：初测文件命中率 82.4%（3 题被测试文件/向量排名压过源码定义）→ 代码切片 `tsvector` 并入符号元数据、检索新增“符号名精确命中”信号（3× RRF 权重）后复测 100%/MRR 0.971。 |
| SC-C04 | 每条代码引用都包含相对路径与起止行号，且行号落在文件真实行范围内 | ✅ 通过 | 引用快照/`data-citations`/历史会话均携带 `documentName`（相对路径）+ `startLine/endLine`（`code-retrieval.test.ts` 断言 `apps/chat.ts` 1-3 落库与恢复）；黄金集引用准确率校验同时要求预期文件且 `1 ≤ startLine ≤ endLine ≤ lineCount`（100%）；前端走查引用卡片显示 `《index.js》· 第 76-135 行 / slugify` 等。 |
| SC-C05 | 001 文档黄金集回归指标不低于基线阈值（hit ≥ 90%、citation ≥ 90%、refusal ≥ 80%）；既有 80 个后端测试全部通过 | ✅ 通过 | 重跑 `pnpm eval`：hit rate@6 **97.0%**（32/33，q13 未命中 p7，仍高于 90%）、MRR 0.679（基线 0.709）、引用准确率 **97.0%**（32/33）、无答案拒答率 **100%**（6/6），阈值判定 PASS；`pnpm test` 共 16 个测试文件 **120 个用例**全部通过（含 001 既有 80 个用例及新增默认全库检索用例）。说明：检索侧新增的符号信号仅作用于 `code_symbols`（文档知识库为空），q13 的页面命中差异来自排序临界波动；文档知识库链路未改变。 |
| SC-C06 | 安全要求全部满足：非 GitHub URL 被拒；私有仓库凭据仅在服务端；前端产物与日志中无 token；失败文案不含上游内部细节 | ✅ 通过 | 见下方「T140 安全复查」。 |
| SC-C07 | `pnpm lint && pnpm typecheck && pnpm test` 全部通过，新增测试覆盖同步增量、代码切分与符号、代码工具与引用 | ✅ 通过 | `pnpm lint`（0 错误）、`pnpm typecheck`（api + web）、`pnpm test`（16 文件 120 用例全通过）、`pnpm build`（api + web 构建成功）均退出码 0；新增测试文件 `code-foundations`（17）、`code-sync`（7）、`code-retrieval`（3）、`code-tools`（8）覆盖 URL/过滤/分词/切分/符号/import/GitHub 客户端/同步增量/检索元数据/引用/代码工具/工具范围隔离。 |

实测命令与基线：
- 代码评测：`pnpm eval -- --golden eval/code-golden.jsonl --baseline eval/code-baseline.json --update-baseline`（需 `pnpm dev` 运行且「ky 代码库」已就绪）。
- 文档回归：`pnpm eval`（需「测试文档」知识库已就绪）。
- 编译产物冒烟：`apps/api/dist` 下 `tree-sitter` / `code-chunker` / `github-client` 在 Node 直接导入并解析 TS 代码成功（确认 `tar-stream` 命名空间导入与 `web-tree-sitter@0.20.8` CJS 导入、wasm 路径在构建产物下可用）。

## T140 安全复查

| 检查项 | 结论 | 说明 / 证据 |
|---|---|---|
| URL 白名单 / SSRF | ✅ | 仓库地址仅接受 `https://github.com/{owner}/{repo}`（可选 `.git`/末尾 `/`），拒绝其它协议/主机/端口/凭据/query/hash/多余路径；GitHub 请求域名来自服务端 `GITHUB_API_BASE_URL` / `GITHUB_TARBALL_BASE_URL`（默认官方域名），不接受用户输入的主机（`code-foundations.test.ts` URL 与 ref 校验用例）。 |
| Token 不泄露 | ✅ | `GITHUB_TOKEN` 仅由 `worker.ts` 注入 GitHub client，作为 `Authorization: Bearer` 头发往固定 GitHub 地址；不进入任何响应/前端；`vite build` 产物中无 `GITHUB_TOKEN/DEEPSEEK_API_KEY/SILICONFLOW_API_KEY/ADMIN_PASSWORD/JWT_SECRET` 等键名（`grep` 核对 0 命中）；GitHub 客户端错误仅含状态码与安全文案（新增测试：配置 token 且上游 401 响应体回显 token 时，`error.message` / `userMessage` 均不含 token）；仓库失败 `errorMessage` 只存安全文案，详情仅进服务端日志。 |
| Tarball 路径与大小防护 | ✅ | 流式 gunzip + tar-stream，不落盘；拒绝绝对路径、`..`、空段、控制字符（计入 `unsafe_path`）；跳过非普通文件（符号链接等）；单文件/文件数/总字节/tarball 大小（content-length + 流式计数）四重上限，超限计入 `too_large`/`limit` 并映射安全文案；tarball 大小超限单测与路径穿越/二进制/符号链接单测均已覆盖。 |
| 失败文案脱敏 | ✅ | `CodeSyncError.userMessage` 映射表（不存在/无权限/凭据无效/限流/ref 不存在/超限/网络/上游），`code-sync.test.ts` 断言 `sk-secret` 不进 `errorMessage`、网络错误最终重试失败为“GitHub 服务暂时不可用，请稍后重试”；入队失败返回 500 安全文案。 |
| 代码工具路径/知识库隔离 | ✅ | `read_code_file` 路径经 `normalizeRepoPath`，拒绝 `../secret.ts` 等越界路径（返回未找到）；`find_code_references` 仅查询 `kbIds` 内 `ready` 代码文件（`code-tools.test.ts` 新增隔离测试：仅在另一未选知识库存在的文件/符号不可读取也不出现在引用结果中）；共享调用预算 `AGENT_MAX_CODE_READS` 限制越权探测；输出追加内容不执行代码。 |
| 其他 | ✅ | 代码知识库禁用文档上传与逐文件 `reprocess`（400）；删除知识库级联清理代码元数据且不触碰上传目录；pg-boss 任务仅传 `repositoryId`；仓库同步任务超时 `expireInSeconds 1800`。 |

## T141 前端体验与 a11y 复查

| 检查项 | 结论 | 说明 |
|---|---|---|
| 创建代码知识库 | ✅ | 「新建知识库」类型下拉（文档/代码）；选择代码后显示 GitHub 仓库地址（必填）与分支/提交（可选）；前端即时校验与后端一致（非 github.com、带端口/query/多余路径、非法 ref 均提示且禁用提交）；错误提示 `role="alert"`、输入框 `aria-invalid`。 |
| 列表与卡片 | ✅ | 代码知识库卡片显示代码图标、状态徽标（等待同步/同步中…/已同步 N 个文件/同步失败）、仓库地址（`github.com/owner/repo`）；存在 `pending/syncing` 仓库时每 2 秒自动轮询；删除确认文案区分代码库（说明不会影响 GitHub 仓库）。 |
| 详情页 | ✅ | 仓库面板：仓库外链（`target="_blank" rel="noreferrer noopener"`）、分支/提交、短 commit（完整值 title）、状态徽标（含加载图标与文本，不只靠颜色）、最近同步时间、文件/切片数、同步按钮（同步中/提交中禁用并转圈，失败时文案「重试同步」）、失败原因 `role="alert"` 区域、`ready` 且 0 文件时的无受支持文件提示；隐藏上传区；文件表格列：文件路径/状态/切片数/行数/大小，无逐文件操作，`TableCaption` 提供 sr-only 标题；空状态区分同步中/失败/无文件。 |
| 对话与检索 | ✅ | 默认检索全部知识库：对话页底部显示「全部知识库 · N 个库 · M 项就绪」（不再提供手动选择），对话与检索调试请求省略 `kbIds`，后端解析全部知识库；显式传 `kbIds` 时仍只检索指定范围（评测与代码工具隔离测试依赖）。代码工具卡片标题：`正在/已读取代码文件：path:start-end`、`正在/已查找符号引用：symbol`，失败态有对应标题；引用卡片与详情弹窗显示行号范围；检索调试对代码结果切换代码图标并展示语言、符号种类+名称、路径与行号范围。 |
| 移动端与走查 | ✅ | 375×812 走查：新建代码知识库对话框完整可见（高 551px）、代码库详情页无横向溢出（`scrollWidth === innerWidth === 375`）；桌面走查真实仓库创建 → 自动同步 → 详情文件表 → 重新同步 → 检索调试 → 对话跨文件提问（`find_code_references` + `search_knowledge_base` 工具卡片与带行号引用卡片）。 |
