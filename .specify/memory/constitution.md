# RAG 知识库问答系统 Constitution

## Core Principles

### I. 规格先行（Spec as the Source of Truth）
所有功能、行为、接口的变更必须先更新 `specs/` 下的规格文档（`spec` → `plan` → `tasks`），再修改代码。代码与规格不一致时，必须显式修正其中之一并在 PR 中说明原因。任何未被 spec 或 plan 覆盖的行为不得合入主分支。

**Rationale**：团队规模小，靠规格文档对齐预期；SDD 要求每个行为都可追溯到需求与验收标准。

### II. 契约先行与端到端类型安全（Contract-First & Type-Safe by Default）
对外 API 先定义在 `specs/*/contracts/openapi.yaml`，前后端据此并行开发。后端 TypeScript 强制 `strict` 模式；所有运行时输入（HTTP body/query/params、环境变量、外部 API 响应）必须经过 Zod schema 校验。数据库结构一律通过 Drizzle schema 与迁移脚本管理，禁止手工修改表结构。

### III. 最小组件面（Simplicity & Minimal Infrastructure）
技术栈以「单一 PostgreSQL（pgvector 扩展）」为核心：关系数据、向量检索、后台任务队列全部落在 PostgreSQL 内。新增任何基础设施组件（Redis、独立消息队列、独立向量库等）必须先在 `research.md` 写决策记录（ADR）并说明现有方案为何不够。优先采用成熟的开源现成方案，不自造轮子。

### IV. 可验证的 RAG 质量（Measurable RAG Quality）
检索、切分、提示词的每次变更都必须用 `eval/` 黄金问答集回归，命中率、MRR、引用准确率不得低于 spec 中定义的 Success Criteria。回答必须给出可追溯到原文切片的引用；检索无结果时必须明确告知用户，禁止编造依据。

### V. 安全与最小权限（Security & Least Privilege）
API 密钥只存放于服务端环境变量，禁止进入前端产物、接口响应或日志；密码使用 Argon2 哈希；上传文件必须校验类型与大小；会话与消息按用户隔离，管理接口仅 admin 可访问；所有外部输入均视为不可信。

### VI. 测试与质量门禁（Test-Gated Delivery）
核心管线（鉴权、文档解析与切分、混合检索、入库任务、引用落库）必须有自动化测试。合入前 `lint + typecheck + test` 必须全部通过；`tasks.md` 中勾选任务完成时，必须已对该任务对应的验收标准做过验证。

## Additional Constraints

- **部署形态**：单机 Docker Compose，无 GPU；向量化调用外部托管 API（SiliconFlow `BAAI/bge-m3`，1024 维）。
- **LLM**：DeepSeek API（OpenAI 兼容协议，默认 `deepseek-chat`），模型名通过环境变量配置。
- **文档范围**：文本型 PDF 与 DOCX；不包含 OCR。
- **用户模型**：小团队内部使用，JWT 登录，不开放自助注册。
- **语言**：规格文档与界面中文优先；代码标识符、提交信息使用英文。

## Development Workflow

- 每个功能以 `specs/NNN-<feature>/` 为一个变更单元：`spec.md`（需求与验收）→ `plan.md`（技术方案）→ `tasks.md`（任务拆解）→ 实现与测试 → 回填任务勾选。
- 修改任一规格文档时，必须同步评估 `tasks.md` 与已有实现是否受影响。
- 所有 spec / plan / tasks 必须通过 Constitution Check 后才能进入实现。

## Governance

本宪法高于其他开发约定。修订需在变更中说明理由并更新版本号；版本号遵循语义化版本（MAJOR：原则不兼容变更，MINOR：新增或扩展原则，PATCH：措辞澄清）。

**Version**: 1.0.0 | **Ratified**: 2026-12-30 | **Last Amended**: 2026-12-30
