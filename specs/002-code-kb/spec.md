# Feature Specification: 代码知识库（GitHub 仓库）

**Feature Branch**: `002-code-kb`
**Created**: 2026-12-31
**Status**: Implemented
**Input**: 为 RAG 应用增加“代码知识库”：通过填写 GitHub 仓库地址接入代码库，按代码结构切分并建立符号索引，支持代码检索、带行号的引用，以及跨文件关联问答（定义/引用追踪）。不包含本地上传。

## User Scenarios & Testing

### User Story 1 - 创建代码知识库并同步 GitHub 仓库 (Priority: P1)

作为团队成员，我希望在新建知识库时选择“代码知识库”并填写 GitHub 仓库地址，系统在后台拉取仓库、按代码结构切分入库，并展示同步状态与文件列表，以便团队代码可被检索和问答。

**Why this priority**: 代码知识库是后续检索与问答的输入；仓库接入与同步是所有能力的前置。

**Independent Test**: 创建代码知识库（仓库 URL + 可选分支）→ 仓库状态 `pending → syncing → ready`，文件列表出现受支持语言的代码文件且切片数 > 0；仓库有新提交后点击“同步”只更新变化文件。

**Acceptance Scenarios**:

1. **Given** 已登录，**When** 新建知识库选择“代码知识库”并填写合法 GitHub 仓库地址（如 `https://github.com/owner/repo`，可选分支/标签/commit），**Then** 返回 201 并自动触发首次同步，列表/详情显示类型为“代码”。
2. **Given** 仓库地址非法（非 `github.com`、缺少 owner/repo、包含多余路径等），**When** 提交，**Then** 返回 400 与可读提示，不创建知识库。
3. **Given** 首次同步完成，**When** 查看知识库详情，**Then** 显示仓库地址、分支、当前 commit（短 SHA）、最近同步时间、文件数、切片数，以及每个文件（相对路径）的状态与切片数。
4. **Given** 代码知识库正在同步，**When** 再次触发同步，**Then** 返回 409，不产生并发同步。
5. **Given** 仓库有新提交（新增/修改/删除文件），**When** 同步完成，**Then** 新增/修改文件重新切片并更新向量，已删除文件及其切片/符号被移除，未变化文件不重新嵌入。
6. **Given** 同步失败（仓库不存在/无权访问/超限/嵌入失败等），**When** 查看详情，**Then** 仓库状态为 `failed` 且展示安全的可读原因（不泄露 token 与上游内部细节），可再次点击同步重试。
7. **Given** 代码知识库，**When** 调用文档上传接口，**Then** 返回 400（代码知识库不支持上传文档）。
8. **Given** 代码知识库，**When** 删除知识库，**Then** 仓库记录、文件、切片、符号与 import 记录一并清理（历史消息的引用快照保留）。
9. **Given** 管理员在服务端配置了 `GITHUB_TOKEN`，**When** 同步私有仓库，**Then** 以只读凭据拉取成功；未配置时同步私有仓库返回可读失败提示。
10. **Given** 仓库包含不支持的文件、二进制、`node_modules`/`dist`/lockfile、超大文件或路径穿越条目，**When** 同步，**Then** 这些文件被跳过（记录跳过数量），同步继续完成。

---

### User Story 2 - 代码检索与带行号的引用 (Priority: P1)

作为团队成员，我希望在检索调试或对话中查询代码知识库，结果返回文件路径、符号与行号范围，回答中的引用能定位到具体文件与行。

**Why this priority**: 代码检索与引用是代码知识库的核心价值，也是与 001 现有问答链路打通的验证点。

**Independent Test**: 在「检索调试」中查询代码相关问题，结果卡片展示相对路径、行号范围、语言与符号；在对话中提问后，引用面板显示 `path:行号范围`，刷新历史会话后引用一致。

**Acceptance Scenarios**:

1. **Given** 代码知识库已就绪，**When** 在检索调试中查询，**Then** 每条结果显示相对路径、起止行号、语言与符号名（如有），并保留向量/关键词/RRF 三路排名。
2. **Given** 提问代码相关问题，**When** 助手回答，**Then** `[n]` 引用指向具体代码切片，引用快照持久化路径与行号范围，历史会话重新打开后仍能展示。
3. **Given** 同时选择文档知识库与代码知识库提问，**When** 回答，**Then** 两类来源都能被检索、引用与展示。
4. **Given** 代码知识库中没有能回答问题的内容，**When** 提问，**Then** 按既有口径只回复固定“未在所选知识库中找到相关内容”且不产生引用。
5. **Given** 一段代码标识符（如 `createChatStream` 或 `feature_flag`），**When** 以该标识符查询，**Then** 关键词路能命中包含该标识符的切片（驼峰/下划线拆分前后均可命中）。

---

### User Story 3 - 跨文件关联问答（Agent 工具）(Priority: P1)

作为团队成员，我希望能问“这个函数在哪定义、被谁调用、某条逻辑怎么串起来”这类跨文件问题，Agent 能通过工具读取文件内容并查找符号引用，回答仍带可追溯引用。

**Why this priority**: 单纯切片相似度无法覆盖代码间的引用与调用关系，工具链是代码知识库区别于文档知识库的关键能力。

**Independent Test**: 询问某符号的定义与引用位置，Agent 调用检索、`read_code_file`、`find_code_references`，最终回答给出文件路径与行号并带引用。

**Acceptance Scenarios**:

1. **Given** 查询某符号的定义，**When** Agent 调用检索工具，**Then** 结果包含符号名、类型（function/class/method 等）与定义行号。
2. **Given** 需要查看某文件部分内容，**When** Agent 调用 `read_code_file(path, startLine?, endLine?)`，**Then** 返回带行号的代码内容；未指定范围且文件超过上限时返回文件大纲（符号与行范围）；单次返回不超过配置的行数上限。
3. **Given** 需要查找某符号被哪些文件使用，**When** Agent 调用 `find_code_references(symbol)`，**Then** 返回定义位置与若干使用位置（`file:line` + 上下文片段），结果限定在所选知识库内。
4. **Given** `read_code_file` 返回的内容被回答采用，**When** 生成引用，**Then** 对应切片被注册为引用并按 `path:行号范围` 展示。
5. **Given** 同时选择多个代码知识库且存在同路径文件，**When** 调用 `read_code_file` 未指定仓库，**Then** 返回歧义提示（列出候选仓库），而不是随意选择。
6. **Given** 未选择任何代码知识库，**When** 对话，**Then** 不注册代码专用工具，行为与 001 完全一致。

---

### User Story 4 - 代码检索调试与质量回归 (Priority: P2)

作为开发者，我希望有代码问答黄金集与评测脚本，用数据验证代码切分、检索与工具效果，并防止后续回归。

**Why this priority**: 体现质量可验证原则；依赖 US1–US3 完成。

**Independent Test**: 运行代码黄金集评测，输出文件命中率、引用准确率、无答案拒答率与跨文件题结果，并按阈值返回退出码。

**Acceptance Scenarios**:

1. **Given** `eval/code-golden.jsonl`（≥15 题，含 ≥3 道跨文件关联题与 ≥2 道无答案题），**When** 运行评测，**Then** 输出文件命中率、引用准确率、无答案拒答率与跨文件题通过情况，并按阈值判定退出码。
2. **Given** 001 文档黄金集，**When** 运行 `pnpm eval`，**Then** 既有指标不下降（hit rate@6 ≥ 90%、引用准确率 ≥ 90%、无答案拒答率 ≥ 80%）。

---

### Edge Cases

- 空仓库 / 仓库中没有受支持的语言文件 → 同步成功但文件数为 0，并给出可读提示；问答按“无 ready 文档”固定回复。
- 分支/标签/commit 不存在 → 同步失败并提示“分支或提交不存在”（安全文案）。
- 私有仓库未配置 token、token 无效或无权限 → 安全失败提示；token 永不出现在响应、前端或日志。
- GitHub 限流（403/429）→ 安全失败提示，可稍后重试。
- 单文件语法解析失败 → 降级为按行窗口切分并保留行号；仍失败则该文件 `failed`，不影响其他文件。
- 文件重命名 → 视为删除旧路径 + 新增新路径。
- 同步过程中删除知识库 → 任务安全结束，不写入孤儿数据。
- 同一仓库重复同步且 commit 未变 → 不调用嵌入接口，快速完成。
- 嵌入服务暂时失败 → 同步任务可重试；每文件事务写入，不残留半成品切片。
- 超出限制的仓库（文件数 / 单文件 / 总字节 / 下载大小）→ 拒绝并提示调整限制或缩小仓库。
- tar 条目包含 `..` 或绝对路径、符号链接 → 跳过，不写文件系统（代码内容仅存数据库）。
- 同一路径或不同路径内容相同的文件（如多个空 `__init__.py`）→ 各自独立入库，不触发去重冲突。

## Requirements

### Functional Requirements

**知识库与仓库接入**

- **FR-C01**: 新建知识库 MUST 支持类型 `document`（默认，兼容既有）或 `code`；类型创建后不可修改。
- **FR-C02**: 代码知识库 MUST 通过 GitHub 仓库地址创建（`https://github.com/{owner}/{repo}`，兼容 `.git` 后缀与末尾斜杠），可选指定分支/标签/commit（缺省为仓库默认分支）；MUST 拒绝非 `github.com` 地址与非法格式。
- **FR-C03**: 一个代码知识库 MUST 绑定一个仓库；代码知识库 MUST NOT 接受文档上传接口（返回 400）。
- **FR-C04**: 删除代码知识库 MUST 级联清理仓库记录、文件、切片、符号与 import 记录；历史消息的引用快照保留。

**同步与入库**

- **FR-C05**: 创建代码知识库 MUST 入队首次同步任务并异步执行；同步状态机 `pending → syncing → ready | failed`；同步中重复触发 MUST 返回 409。
- **FR-C06**: 同步 MUST 将目标 ref 解析为 commit SHA，下载该 commit 的 tarball（流式、限制大小），只处理受支持代码文件（v1：`.ts/.tsx/.js/.jsx/.mjs/.cjs/.py`），并跳过排除目录/文件（`node_modules`、`dist`、`build`、`coverage`、`.git`、lockfile、二进制、超限文件）。
- **FR-C07**: 同步 MUST 以“路径 + 内容哈希”做增量：内容未变的文件 MUST NOT 重新切片或重新嵌入；新增/变更文件重新处理；仓库中已不存在的文件 MUST 被删除。
- **FR-C08**: 单文件入库 MUST 原子替换其切片、符号与 import（事务）；单文件失败 MUST 记录该文件 `failed` 与安全可读原因，且不影响其他文件。
- **FR-C09**: 同步完成 MUST 更新仓库 commit SHA、文件数、切片数、最近同步时间；失败 MUST 记录安全文案并允许重试；上游错误详情 MUST 仅进入服务端日志。
- **FR-C10**: 同步 MUST 受配置上限保护：单文件字节、文件数、总字节、tarball 大小、代码读取行数（见 NFR-C02）。

**代码切分与索引**

- **FR-C11**: 代码文件 MUST 按语法结构切分（函数、类、方法、模块顶层等）；每个切片 MUST 记录相对路径、语言、起止行号、符号名与符号类型（模块级切片可为空）；超过 token 预算的声明 MUST 再切分并保留行号范围。
- **FR-C12**: 语法解析 MUST 支持 TypeScript/TSX/JavaScript/JSX 与 Python；解析失败的文件按降级策略处理（行窗口切分并保留行号）。
- **FR-C13**: 系统 MUST 维护符号索引（符号名、限定名、类型、起止行、所属文件/切片）与文件级 import 关系（模块说明符、导入名、可解析的本地目标文件）。
- **FR-C14**: 代码切片的全文索引 MUST 对标识符拆分（驼峰、下划线、数字边界、路径分隔符）并保留原标识符；向量 MUST 继续使用现有 1024 维嵌入模型；切片嵌入文本 MUST 带路径/语言/符号上下文头（存储内容保持原始代码）。

**检索、引用与问答**

- **FR-C15**: 检索结果 MUST 返回代码元数据：`sourceType`、`startLine`、`endLine`、`language`、`symbolName`、`symbolKind`（文档切片为 `upload`/null）；既有字段保持兼容。
- **FR-C16**: 引用 MUST 记录代码快照（相对路径、起止行、符号路径）；流式 `data-citations`、持久化与历史会话展示 MUST 一致；引用口径保持“仅回答实际引用的 `[n]`”。
- **FR-C17**: 工具返回给模型的来源格式 MUST 包含相对路径与行号范围（如 `src/a.ts:12-40 · function foo`）。
- **FR-C18**: 当所选知识库包含已就绪代码文件时，Agent MUST 额外拥有 `read_code_file(path, startLine?, endLine?, repository?)` 与 `find_code_references(symbol, repository?)` 工具；不包含时 MUST NOT 注册。
- **FR-C19**: `read_code_file` MUST 仅访问所选知识库对应仓库中的文件；MUST 限制单次返回行数；未指定范围且超过上限时 MUST 返回文件大纲；被回答采用的内容 MUST 注册为引用（`path:行号范围`）。
- **FR-C20**: `find_code_references` MUST 基于符号索引与标识符精确匹配，返回定义与使用位置（`file:line` + 上下文片段），结果数量有上限，限定所选知识库。
- **FR-C21**: 所选多个代码知识库存在同路径或同名歧义时，代码工具 MUST 返回候选列表并提示指定 `repository`，不得随机选择。
- **FR-C22**: 系统提示 MUST 保留既有回答与无答案拒答规则，并补充代码场景指引（按路径/符号引用、跨文件时读文件/查引用、在预算内调用工具）。
- **FR-C23**: 检索调试页 MUST 展示代码元数据（路径、行号、语言、符号）；对话引用面板 MUST 展示路径与行号范围；文档知识库 UI 行为保持不变。
- **FR-C24**: 工具预算 MUST 受配置限制：检索次数沿用 `AGENT_MAX_SEARCH_CALLS`，代码读取/引用查询新增 `AGENT_MAX_CODE_READS`；超限返回提示而不抛错。

**前端**

- **FR-C25**: 新建知识库对话框 MUST 支持选择类型；选择代码知识库时展示仓库地址（必填）与分支（可选）输入并做基础格式校验。
- **FR-C26**: 代码知识库详情页 MUST 展示仓库信息（地址、分支、commit、状态、最近同步时间、错误信息、文件/切片计数）与“同步最新代码”按钮，并展示文件列表（相对路径、状态、切片数、失败原因）；MUST NOT 展示上传区域与逐文件的重新处理/下载/删除操作。
- **FR-C27**: 知识库列表、详情与对话知识库选择器 MUST 标识知识库类型（文档 / 代码）。

**评测**

- **FR-C28**: MUST 提供代码黄金集 `eval/code-golden.jsonl`（≥15 题，含 ≥3 道跨文件调用链题、≥2 道无答案题，附预期路径/符号/关键词）与评测入口，输出文件命中率、引用准确率、无答案拒答率与跨文件题结果。
- **FR-C29**: 既有 `pnpm eval` 文档黄金集评测 MUST 继续可运行且指标不回归。

### Non-Functional Requirements

- **NFR-C01 性能**：代码单文件解析 + 切分 ≤ 200ms（普通文件）；检索 P95 ≤ 500ms（代码知识库切片量 ≤ 2 万）。
- **NFR-C02 可配置**：新增并校验环境变量：`GITHUB_TOKEN`（可选）、`GITHUB_API_BASE_URL`、`GITHUB_TARBALL_BASE_URL`、`CODE_MAX_FILE_BYTES`（默认 200KB）、`CODE_MAX_FILES`（1000）、`CODE_MAX_TOTAL_BYTES`（20MB）、`CODE_MAX_TARBALL_BYTES`（100MB）、`CODE_READ_MAX_LINES`（200）、`AGENT_MAX_CODE_READS`（4）。
- **NFR-C03 安全**：仅允许 `github.com` 仓库地址（SSRF 防护）；token 仅服务端使用，不进入响应、前端或日志；tarball 条目路径不可信（不写文件系统、防路径穿越）；代码内容属于用户数据，不记录到日志。
- **NFR-C04 最小依赖**：不新增基础设施组件；新增依赖仅限纯 JS/WASM（`tar`、`web-tree-sitter` + WASM 语法），不引入需本地编译的原生模块（保证 Docker/glibc 与 ARM 兼容）。
- **NFR-C05 可观测**：同步日志包含 repositoryId、commit、文件统计、跳过原因计数与耗时；错误脱敏。
- **NFR-C06 兼容**：既有文档知识库的接口、行为、测试与 UI 不回归。

### Key Entities

- **KnowledgeBase（扩展）**：`type`（`document` | `code`）。
- **CodeRepository**：代码知识库的 GitHub 仓库绑定（owner、name、规范化 repoUrl、ref、currentCommitSha、status、errorMessage、fileCount、chunkCount、lastSyncedAt）。
- **CodeFile（复用 Document）**：代码文件（相对路径 filename、`sourceType=github`、内容哈希、行数、原始文本、状态、切片数）。
- **CodeChunk（扩展 Chunk）**：增加 `language`、`symbolName`、`symbolKind`、`startLine`、`endLine`。
- **CodeSymbol**：符号索引（name、qualifiedName、kind、startLine、endLine、language、documentId、chunkId、kbId）。
- **CodeImport**：文件级 import（fromDocumentId、specifier、importedNames、resolvedDocumentId）。
- **Citation（扩展）**：增加 `startLine`、`endLine`。

## Success Criteria

### Measurable Outcomes

- **SC-C01**：接入一个 ≤500 文件、≤5MB 的 GitHub 仓库（真实 BGE-M3），从创建到首次同步 `ready` ≤ 5 分钟；状态变化对用户可见。
- **SC-C02**：仓库无变化时再次同步不调用嵌入接口；有新提交时仅对变更文件重新嵌入。
- **SC-C03**：代码黄金集（≥15 题）：文件命中率@6 ≥ 85%，引用准确率 ≥ 85%，无答案拒答率 ≥ 80%；跨文件题（≥3）中 ≥ 2 题经工具链答对。
- **SC-C04**：每条代码引用都包含相对路径与起止行号，且行号落在文件真实行范围内。
- **SC-C05**：001 文档黄金集回归指标不低于基线阈值（hit ≥ 90%、citation ≥ 90%、refusal ≥ 80%）；既有 80 个后端测试全部通过。
- **SC-C06**：安全要求全部满足：非 GitHub URL 被拒；私有仓库凭据仅在服务端；前端产物与日志中无 token；失败文案不含上游内部细节。
- **SC-C07**：`pnpm lint && pnpm typecheck && pnpm test` 全部通过，新增测试覆盖同步增量、代码切分与符号、代码工具与引用。

## Assumptions & Out of Scope

**Assumptions**：
- 团队代码托管在 GitHub（公开或私有）；私有仓库由管理员在服务端配置只读 `GITHUB_TOKEN`。
- 小团队内部使用：所有登录成员均可创建代码知识库并触发同步，不做仓库级权限隔离。
- v1 代码语言以 TypeScript/JavaScript 与 Python 为主；其他语言后续扩展。

**Out of Scope（v1）**：
- 本地文件夹/zip 上传；GitHub 以外的代码托管来源（GitLab/Gitee/自建）。
- GitHub App / Webhook 自动同步、PR 级增量、定时同步。
- 一个知识库绑定多个仓库、仓库子目录限定（subPath）。
- 完整调用图/类型解析（LSP 级）、跨语言跳转、代码仓库级搜索语法过滤。
- 代码专用嵌入模型（由黄金集评测结果决定后续是否引入）。
- 代码文件在线编辑或语法高亮预览（仅展示路径、行号与引用片段）。
