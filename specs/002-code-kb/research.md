# Research & ADR: 代码知识库（002-code-kb）

针对代码知识库设计中的关键技术选型记录决策与权衡（对应 Constitution 原则 III：新依赖/新方案须记录决策）。

## ADR-001：仓库同步采用 tarball 快照 + 内容哈希增量（而非 Compare API / 逐文件 API）

**背景**：需要首次全量入库、后续增量更新与删除检测，同时控制 GitHub API 配额（未认证 60 次/小时，认证 5000 次/小时）。

**方案对比**：
- A. Trees API + Contents API 逐文件拉取：每个文件 1 次请求，几百文件即触发限流。
- B. Compare API 获取变更列表，再按需拉取变更文件：需要处理 300 文件分页上限、重命名、强推等边界，实现复杂。
- C. **下载目标 commit 的 tarball 一次完整快照，按“路径 + SHA-256”与库中已有文件比对**：每次同步只需 2 次请求（解析 commit SHA + 下载 tarball），重命名/强推天然退化为“删除旧路径 + 新增新路径”，无分页与状态漂移问题；代价是每次同步都要下载整个仓库 tarball（由上限保护）。

**决策**：采用 C。仓库规模上限由 `CODE_MAX_TARBALL_BYTES`（默认 100MB）、`CODE_MAX_FILES`（默认 1000）、`CODE_MAX_TOTAL_BYTES`（默认 20MB）保护；tarball 流式解压，仅把受支持文件留在内存。

**后果**：大仓库同步带宽/内存成本较高，但可通过调大上限或后续切换方案 B 优化；v1 以小中型团队代码库（≤ 500 文件 / 5MB 典型）为目标。

## ADR-002：代码解析与切分采用 `web-tree-sitter`（WASM 语法）

**背景**：需要按函数/类/方法切分并提取符号与 import；团队后端运行在 Node.js，生产镜像含 glibc 与 ARM 场景。

**方案对比**：
- A. 正则/语言分隔符切分（如 LangChain recursive splitter）：实现简单，但符号范围与嵌套结构不可靠，无法支撑符号索引与 `find_code_references`。
- B. 原生 `tree-sitter` Node 绑定：需要 node-gyp/预编译二进制，增加 Docker 多架构构建风险（NFR-C04）。
- C. **`web-tree-sitter` + WASM 语法文件**（npm 包 `tree-sitter-wasms` 提供 typescript/tsx/javascript/python wasm）：纯 JS/WASM，跨平台一致；首次加载有初始化开销（进程内单例，一次加载）。

**决策**：采用 C；语法加载失败或文件语法解析不可用时降级为按行窗口切分（仍保留行号与语言）。解析失败不阻断同步。

**后果**：需在实现时验证所选 npm 包的 wasm 路径与导出语言（T103），并缓存 parser/language 实例；不支持的语言文件直接跳过（v1 仅 TS/JS/TSX/JSX/Python）。

## ADR-003：复用现有 `documents` / `chunks` / `citations` 与 `BAAI/bge-m3`

**背景**：检索、引用、会话、检索调试页均围绕 `chunks JOIN documents` 设计；换一套代码专用表会分裂检索与引用链路。

**决策**：
- 代码文件作为 `documents` 行（`source_type='github'`），切片写入既有 `chunks`（新增 `language` / `symbol_name` / `symbol_kind` / `start_line` / `end_line`）；`citations` 增加 `start_line` / `end_line`。混合知识库问答天然可用。
- 向量继续使用 `BAAI/bge-m3`（1024 维），避免双模型、双维度与迁移成本；切片嵌入文本前置“文件/语言/符号”上下文头提升代码语义检索效果。
- 若后续代码黄金集显示检索命中率不足，再以 ADR 形式评估代码专用 embedding（需处理维度迁移与双模型维护）。

**后果**：文档与代码共用检索 SQL 与 UI 组件；代码特有的符号索引放在独立表 `code_symbols`（定义）与 `code_imports`（文件依赖），避免污染 `chunks` 主表。

## ADR-004：GitHub 访问使用“公开仓库匿名 + 服务端可选 `GITHUB_TOKEN`”

**背景**：团队代码多为私有仓库；前端传入 PAT 会带来密钥存储、泄露与审计问题。

**决策**：
- 前端只提交仓库 URL 与可选 ref；token 由管理员配置在服务端环境变量 `GITHUB_TOKEN`（只读权限），服务端请求 GitHub 时附带，不进入响应、前端或日志。
- URL 仅接受 `https://github.com/{owner}/{repo}`（兼容 `.git` 与末尾 `/`），其余主机一律拒绝，避免 SSRF；GitHub API 与 tarball 主机为固定可配置地址（便于测试 mock）。
- 私有仓库无 token 时统一返回“仓库不存在或无权访问”，不区分 404 与 403，避免探测。

**后果**：一个部署实例共享一个 GitHub 读凭据；适合小团队内部工具。多租户/按用户 OAuth 留作后续演进。

## ADR-005：跨文件关联用“Agent 多步工具”（`read_code_file` + `find_code_references`），不上完整调用图

**背景**：代码切片相似度无法覆盖 import/调用关系；完整调用图（跨语言解析、动态调用、框架路由）维护成本与误报都高。

**决策**：
- 保留 `search_knowledge_base`（混合检索 + 符号元数据）。
- 新增两个受预算限制的工具：`read_code_file`（读取原始文件内容/行范围/大纲，使用 `documents.raw_content`）与 `find_code_references`（基于 `code_symbols` 定义 + 切片标识符精确匹配（正则词边界）查找使用位置）。
- `code_imports` 记录文件级 import 供展示与后续图扩展；v1 不做自动一跳扩展。

**后果**：跨文件问题通过 2–4 步工具调用解决，上下文与 LLM 成本可控，易于用黄金集评测；缺点是多轮延迟略高，复杂调用链仍可能遗漏，由评测数据决定是否演进。

## ADR-006：一个代码知识库绑定一个 GitHub 仓库

**理由**：简化数据模型（`kb_id` 唯一）、引用定位（路径无仓库前缀）与同步状态机；同路径歧义只在用户同时选择多个代码知识库时出现，由工具返回候选并要求指定 `repository`。多仓库聚合与 subPath 限定列入 Out of Scope。

## ADR-007：代码原始内容存数据库（`documents.raw_content`）

**理由**：`read_code_file` 需要按行读取完整文件，而 tarball 不落盘（安全与清理简单）。代码仓库受 20MB 总量上限约束，存 `text` 列在单机 PostgreSQL 上成本可接受，且随知识库/文件删除自动级联清理。若未来支持大仓库，可改为对象存储/本地缓存目录。
