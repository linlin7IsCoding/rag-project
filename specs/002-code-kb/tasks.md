# Tasks: 代码知识库（GitHub 仓库）

**Feature**: `002-code-kb` | **Spec**: [spec.md](./spec.md) | **Plan**: [plan.md](./plan.md) | **Data Model**: [data-model.md](./data-model.md)
**Format**: `[ID] [P?] [Story] 描述`（`[P]` 表示可并行；`[US1]`–`[US4]` 对应 spec 中用户故事）

## Phase 1: Setup（基础设施准备）

- [x] **T101** 扩展 `apps/api/src/db/schema.ts` 并生成迁移 `apps/api/drizzle/0001_code_kb.sql`：`knowledge_bases.type`；`documents.source_type / raw_content / line_count`；`chunks.language / symbol_name / symbol_kind / start_line / end_line`；`citations.start_line / end_line`；新表 `code_repositories`、`code_symbols`、`code_imports` 及索引/CHECK（按 data-model.md）；验证 `pnpm db:migrate` 在既有 dev/test 库幂等通过
- [x] **T102** [P] `apps/api/src/config/env.ts` 与 `.env.example` 新增并校验：`GITHUB_TOKEN`、`GITHUB_API_BASE_URL`、`GITHUB_TARBALL_BASE_URL`、`CODE_MAX_FILE_BYTES`、`CODE_MAX_FILES`、`CODE_MAX_TOTAL_BYTES`、`CODE_MAX_TARBALL_BYTES`、`CODE_READ_MAX_LINES`、`AGENT_MAX_CODE_READS`
- [x] **T103** 接入并验证新增依赖：`tar-stream`、`web-tree-sitter`、`tree-sitter-wasms`（spike：确认 wasm 路径与 typescript/tsx/javascript/python 加载，写最小解析冒烟测试；不可用则更换 grammar 包并更新 research.md）
- [x] **T104** 契约与类型骨架：将 `specs/002-code-kb/contracts/openapi.yaml` 增量合并进 `specs/001-rag-mvp/contracts/openapi.yaml`（保留 002 增量文件）；定义共享 Zod/DTO 类型（KB type、repository 摘要、代码元数据字段）

## Phase 2: Foundational（阻塞所有用户故事）

- [x] **T105** [P] `modules/code/repo-url.ts`：GitHub 仓库 URL 解析/规范化/校验（仅 `github.com`，兼容 `.git` 与末尾 `/`，拒绝多余路径/凭据/其它主机）+ 单元测试
- [x] **T106** [P] `modules/code/file-filter.ts`：扩展名→language 映射、排除目录/文件、二进制与 UTF-8 判断、单文件/文件数/总字节限制、跳过原因统计 + 单元测试
- [x] **T107** [P] `modules/code/code-tsv.ts`：标识符感知分词（驼峰/下划线/数字/路径拆分 + 保留原 token + 中文 jieba）与查询分词 + 单元测试
- [x] **T108** `modules/code/github-client.ts`：`resolveCommit`（Accept: sha，ref 默认 HEAD）、`downloadTarball`（流式 gunzip+tar-stream、大小上限、条目路径安全、auth 仅服务端）、`CodeSyncError` 安全错误映射 + 用 fake fetch 与测试内生成的 tarball fixture 做单元测试（含 token 请求头/不泄露、401/403/404/422/429/5xx、超限、路径穿越、跳过符号链接）
- [x] **T109** `modules/code/tree-sitter.ts`：WASM 加载单例、符号定义提取（TS/TSX/JS/JSX 与 Python）与 import 提取（含 TS `import type`、Python 相对/绝对 import）+ 单元测试（含解析失败返回空结果）
- [x] **T110** `modules/code/code-chunker.ts`：AST → 切片（函数/类/方法/接口/类型/枚举/模块级；类方法独立成块、其余成员合并；超长声明按行拆分并重叠；降级行窗口切分）+ 单元测试（符号名、限定名、行号范围、嵌套、超长、语法错误降级）
- [x] **T111** `modules/code/code-index-writer.ts`：单文件事务写入（锁 document、替换 chunks/code_symbols/code_imports、更新 document 为 ready）+ 单元测试（幂等替换、失败回滚、被删除文档跳过）
- [x] **T112** `modules/ingestion/queue.ts` + `worker.ts` + `app.ts`/plugin：新增 `code-repo-sync` 队列（retryLimit 2 / retryDelay 30 / expireInSeconds 1800）与 worker 订阅；注入可替换的 `GitHubClient`（测试用 fake）

## Phase 3: US1 - 创建代码知识库并同步 GitHub 仓库 (P1)

- [x] **T113** [US1] 知识库创建扩展：`knowledge-bases/service.ts` 与 `routes.ts` 接受 `type`/`code { repoUrl, ref? }`，事务创建 KB + `code_repositories(pending)` + 入队同步；拒绝非法 URL/ref；文档上传接口对代码库返回 400；代码文件 `reprocess` 返回 400
- [x] **T114** [US1] DTO/查询扩展：`KnowledgeBase` 增加 `type` 与 `repository` 摘要（列表/详情 join `code_repositories`）；`DocumentDto` 增加 `sourceType`、`lineCount`；`deleteDocument` 仅对上传文件清理本地磁盘
- [x] **T115** [US1] `modules/code/sync-service.ts`：同步编排（条件置 syncing → resolveCommit → downloadTarball → 过滤 → 内容哈希 diff → 删除移除文件 → upsert 待处理 documents → 解析/切分/符号提取（单文件失败隔离）→ 批量嵌入 → 每文件事务写入 → 更新仓库 commit/status/计数/时间 → 失败重试与最终安全失败处理）
- [x] **T116** [US1] `POST /api/knowledge-bases/:kbId/sync`：非代码库 400、同步中 409、入队成功 202 `{ status: 'pending' }`、入队失败失败态与安全 500
- [x] **T117** [US1] US1 后端集成测试（fake GitHub client + FakeEmbedding）：首次同步 ready 且 chunks/symbols/imports 正确；无变化再次同步不调用嵌入；新增/修改/删除文件增量正确；空仓库；解析失败隔离；仓库错误（not found/ref/凭据/限流/超限）返回安全文案；私有仓库 token 头传递；并发 409；KB 删除级联；上传被拒；代码文件删除不触碰上传目录
- [x] **T118** [US1] 前端类型与 API（`lib/types.ts`、`lib/api.ts`）：`KnowledgeBaseType`、`CodeRepositorySummary`、`KnowledgeBase.type/repository`、`DocumentItem.sourceType/lineCount`、`kbApi.create` 扩展、`kbApi.sync`
- [x] **T119** [US1] `KbListPage.tsx`：新建对话框类型选择（文档/代码）、代码仓库地址与可选 ref 输入与格式校验；卡片类型标识与仓库地址展示；删除确认文案按类型区分
- [x] **T120** [US1] `KbDetailPage.tsx`：代码知识库分支——仓库面板（地址链接、ref、短 commit、状态、最近同步时间、错误信息、文件/切片数、同步按钮）、同步/轮询逻辑、文件表格（路径/状态/切片数/大小/失败原因，无逐文件操作）、无受支持文件提示；隐藏上传区与上传逻辑
- [x] **T121** [P] [US1] `KbMultiSelect.tsx` 与对话侧知识库选项显示类型标签（文档/代码）
- [x] **T122** [US1] 浏览器走查：真实 GitHub 仓库创建代码知识库 → 观察 `pending→syncing→ready` 与文件/切片列表 → 再次同步无变化 → 失败场景提示 → 删除知识库

## Phase 4: US2 - 代码检索与带行号的引用 (P1)

- [x] **T123** [US2] `retrieval/search.ts` 与 `/retrieval/search` DTO：返回 `sourceType/startLine/endLine/language/symbolName/symbolKind`；查询侧标识符分词与 tsquery 召回验证（含驼峰/下划线标识符查询测试）
- [x] **T124** [US2] 引用链路扩展：`CitationRegistry` 快照、`citations` 落库、`data-citations`、conversations DTO 增加 `startLine/endLine`；更新既有 chat/conversations 测试并新增代码引用落库/历史恢复测试
- [x] **T125** [US2] `chat/retrieval-tool.ts`：代码来源格式化 `path:start-end · kind symbol`；新增/更新单测；引用口径（仅实际 `[n]`）保持不变
- [x] **T126** [US2] 前端：`Citation`/`RetrievalResult` 类型、`formatCitationLocation`（行号范围）、`ChatMessage` 引用展示、`RetrievalPage` 代码元数据徽标与图标、无障碍标签
- [x] **T127** [US2] 集成测试：代码库检索元数据；混合知识库（文档+代码）问答引用；代码库无答案拒答且无引用
- [x] **T128** [US2] 浏览器走查：检索调试查询代码问题查看路径/行号/符号徽标；对话提问查看行内引用与来源卡片；刷新历史会话引用一致

## Phase 5: US3 - 跨文件关联问答（Agent 工具）(P1)

- [x] **T129** [US3] `chat/code-tools.ts` 实现 `read_code_file`：按所选代码库定位文件（多库歧义返回候选）、行范围夹紧与 `CODE_READ_MAX_LINES` 截断、超限未指定范围返回大纲、降级文件返回前 N 行、带行号输出、覆盖切片注册引用
- [x] **T130** [US3] 实现 `find_code_references`：符号定义（`code_symbols` 名称/限定名精确匹配）+ 使用位置（词边界正则、行号计算、±2 行上下文、合并与上限）、只读所选知识库、注册引用
- [x] **T131** [US3] 工具注册与提示：仅当所选知识库存在 ready 代码文件时注册两个工具（并追加 `CODE_AGENT_PROMPT`）；共享 `AGENT_MAX_CODE_READS` 预算与超限文案；未选代码库行为与 001 完全一致
- [x] **T132** [US3] 单元/集成测试：`read_code_file`（全文/范围/截断/大纲/未找到/歧义/预算）、`find_code_references`（定义/使用/转义/无结果/跨库/预算）、引用注册与行号正确性
- [x] **T133** [US3] 聊天集成测试：scripted fake model 依次调用 `search_knowledge_base` → `read_code_file` → `find_code_references` 生成带代码行号引用的回答；流式事件与持久化一致
- [x] **T134** [US3] 前端：`ChatMessage`/`lib/chat.ts` 支持新工具标题与参数摘要（路径/符号）、工具状态展示与既有样式一致
- [x] **T135** [US3] 浏览器走查（真实 DeepSeek）：跨文件问题（某函数在哪定义、被谁调用）观察工具调用卡片与最终引用；确认答案含路径与行号

## Phase 6: US4 - 代码检索调试与质量回归 (P2)

- [x] **T136** [US4] `eval/code-golden.jsonl`：编写 ≥15 题（≥3 道跨文件调用链题、≥2 道无答案题，预期文件/符号/关键词），含 schema 校验
- [x] **T137** [US4] 扩展 `eval/run.ts`：支持 `expected_files` 代码口径（文件命中率、MRR、引用准确率含文件与行号有效性、拒答率、`crossFilePassRate`）与 `eval/code-baseline.json` 读写；保持 001 文档黄金集行为与阈值不变
- [x] **T138** [US4] 用真实仓库 + DeepSeek + BGE-M3 跑代码评测，按结果调整切分/分词/提示词/工具，直至达到 SC-C03 阈值并写入 `eval/code-baseline.json`；重跑 `pnpm eval` 确认 001 指标不回归
- [x] **T139** [US4] 文档：README 增加代码知识库与评测用法；quickstart 增加 `GITHUB_TOKEN`、代码知识库创建/同步/评测步骤；`docs/architecture.md` 更新代码同步与工具链路图

## Phase 7: Polish & Cross-Cutting

- [x] **T140** [P] 安全复查：URL 白名单/SSRF、token 不出现在前端产物/响应/日志、tarball 路径与大小防护、失败文案脱敏、代码工具路径/知识库范围隔离；补充针对性测试
- [x] **T141** [P] 前端体验与 a11y：代码库加载骨架/空状态/同步中与失败态、移动端布局、新按钮与工具卡片 aria-label
- [x] **T142** 验收与记录：逐条核对 SC-C01～SC-C07（含同步耗时、增量不嵌入、代码黄金集指标、001 回归）写入 `docs/acceptance.md`（或新增代码知识库章节）
- [x] **T143** 最终 Constitution Check + `pnpm lint && pnpm typecheck && pnpm test && pnpm build` 全部通过；勾选本文件任务；更新 `specs/002-code-kb/spec.md` Status 为 Implemented

---

## Dependencies & Execution Order

### 阶段依赖

- **Setup (Phase 1)** → **Foundational (Phase 2)** → US1 → US2 → US3 → US4 → Polish
- **US1** 依赖 Foundational 全部（仓库客户端/过滤/切分/写入/队列）；
- **US2** 依赖 US1（需要代码切片数据）与 T123–T125 检索/引用字段；T126 前端可与 T123 并行准备类型；
- **US3** 依赖 US2（检索结果元数据与引用链路）与 US1（`raw_content`、`code_symbols`）；
- **US4** 依赖 US1–US3 完成（评测需真实代码库数据、检索与工具）；
- **T104 契约合并** 应在 T113/T116/T123/T124 之前完成（契约先行）。

### MVP 范围

US1 + US2 即构成可交付的 MVP（GitHub 代码库同步 + 代码检索与带行号引用）；US3（跨文件工具）紧随其后；US4 质量门禁与 Polish 收尾。

### 并行机会

- Phase 1：T102、T103 可并行；T101 与 T104 可并行；
- Phase 2：T105、T106、T107 相互独立；T108/T109/T110 依赖 T103；T111–T112 依赖 T101；
- Phase 3：T118–T121 前端可与 T115–T116 后端并行；
- Phase 7：T140、T141 可并行。

### 测试任务

- 后端新增测试随对应实现任务同步编写（T105–T111、T117、T123–T125、T127、T132–T133、T140）；集成测试使用 FakeEmbedding 与注入的 fake GitHub client，不访问外部网络；
- 真实 GitHub/DeepSeek/BGE-M3 验证放在走查与评测任务（T122、T128、T135、T138）。
