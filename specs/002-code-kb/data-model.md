# Data Model: 代码知识库（002-code-kb）

在 001 数据模型基础上的增量。所有结构变更均通过 Drizzle schema + 迁移 `0001_code_kb` 管理（禁止手工改表）。

## 1. 表变更

### 1.1 `knowledge_bases`（扩展）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `type` | `text` | `NOT NULL DEFAULT 'document'`，`CHECK (type IN ('document','code'))` | 知识库类型；既有记录自动为 `document` |

### 1.2 `documents`（扩展）

代码文件复用 `documents` 作为“文件文档”行，便于复用检索 SQL、切片、级联删除与引用快照逻辑。

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `source_type` | `text` | `NOT NULL DEFAULT 'upload'`，`CHECK (source_type IN ('upload','github'))` | 来源 |
| `raw_content` | `text` | NULL | 代码文件完整源码（供 `read_code_file` 读取；上传文档为 NULL） |
| `line_count` | `integer` | NULL | 代码文件总行数 |

- 代码文件行：`filename` = 仓库内相对路径（如 `apps/api/src/server.ts`）；`mime_type` = 由扩展名推导的文本 MIME（如 `text/x-typescript` / `text/x-python` / `text/plain`）；`size_bytes` = UTF-8 字节数；`content_hash` = `sha256(path + "\0" + content)`（不同路径同内容不冲突，同路径同内容可幂等去重）；`storage_path` = `github://{owner}/{repo}@{commitSha}/{path}`（不落盘，删除时跳过本地文件清理）；`page_count` = NULL。
- 既有唯一索引 `documents_kb_hash_uq (kb_id, content_hash)` 继续适用；不新增文件路径唯一索引（同步逻辑按 `kb_id + filename + source_type='github'` 精确匹配）。

### 1.3 `chunks`（扩展）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `language` | `text` | NULL | `typescript` / `tsx` / `javascript` / `jsx`（mjs/cjs 归 `javascript`）/ `python` / `text` |
| `symbol_name` | `text` | NULL | 符号名（如 `createChatStream`；模块级切片为 NULL） |
| `symbol_kind` | `text` | NULL | `function` / `class` / `method` / `interface` / `type` / `enum` / `module` 等 |
| `start_line` | `integer` | NULL | 切片起始行（1-based） |
| `end_line` | `integer` | NULL | 切片结束行（含） |

- 代码切片的 `heading_path` 复用为符号面包屑（如 `ChatService > createChatStream`）；`page` 为 NULL。
- `content` 存原始代码片段，不包含上下文头；嵌入文本在入库时拼接 `文件/语言/符号` 上下文头（不落库）。
- `content_tsv` 对代码使用标识符感知分词（见 plan「代码分词」）。

### 1.4 `citations`（扩展）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `start_line` | `integer` | NULL | 引用切片起始行 |
| `end_line` | `integer` | NULL | 引用切片结束行 |

- 代码引用的 `document_name` = 相对路径，`page` = NULL，`heading_path` = 符号面包屑；既有字段不变。
- `citations.chunk_id` 已为 `ON DELETE SET NULL`、`document_name` 等为快照冗余，删除代码文件后历史引用仍可展示。

### 1.5 新表 `code_repositories`

代码知识库与 GitHub 仓库的一对一绑定。

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `uuid` | PK default random | |
| `kb_id` | `uuid` | NOT NULL UNIQUE，FK `knowledge_bases(id) ON DELETE CASCADE` | 一个知识库一个仓库 |
| `repo_url` | `text` | NOT NULL | 规范化地址 `https://github.com/{owner}/{repo}` |
| `owner` | `text` | NOT NULL | |
| `name` | `text` | NOT NULL | |
| `ref` | `text` | NULL | 用户指定分支/标签/commit；NULL 表示仓库默认分支 |
| `current_commit_sha` | `text` | NULL | 最近一次成功同步的 commit SHA |
| `status` | `text` | NOT NULL DEFAULT `'pending'`，CHECK IN (`pending`,`syncing`,`ready`,`failed`) | 同步状态机 |
| `error_message` | `text` | NULL | 对用户安全的失败原因 |
| `file_count` | `integer` | NOT NULL DEFAULT 0 | 已就绪代码文件数 |
| `chunk_count` | `integer` | NOT NULL DEFAULT 0 | 已就绪切片数 |
| `last_synced_at` | `timestamptz` | NULL | 最近成功同步时间 |
| `created_by` | `uuid` | NOT NULL FK `users(id) ON DELETE RESTRICT` | |
| `created_at` / `updated_at` | `timestamptz` | NOT NULL DEFAULT now() | |

索引：`code_repositories_status_idx (status)`。

### 1.6 新表 `code_symbols`

代码符号定义索引（供检索结果增强与 `find_code_references`）。

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `uuid` | PK default random | |
| `kb_id` | `uuid` | NOT NULL FK `knowledge_bases(id) ON DELETE CASCADE` | |
| `document_id` | `uuid` | NOT NULL FK `documents(id) ON DELETE CASCADE` | 所属文件 |
| `chunk_id` | `uuid` | NOT NULL FK `chunks(id) ON DELETE CASCADE` | 定义所在切片 |
| `name` | `text` | NOT NULL | 短名（方法/函数名） |
| `qualified_name` | `text` | NOT NULL | 限定名（如 `ChatService.createChatStream`） |
| `kind` | `text` | NOT NULL | `function` / `class` / `method` / `interface` / `type` / `enum` / `variable` 等 |
| `language` | `text` | NOT NULL | |
| `start_line` / `end_line` | `integer` | NOT NULL | 定义行范围 |
| `created_at` | `timestamptz` | NOT NULL DEFAULT now() | |

索引：`code_symbols_kb_name_idx (kb_id, lower(name))`、`code_symbols_document_idx (document_id)`、`code_symbols_kb_qualified_idx (kb_id, lower(qualified_name))`。

### 1.7 新表 `code_imports`

文件级 import 关系（展示文件依赖；后续图扩展的基础）。

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `id` | `uuid` | PK default random | |
| `kb_id` | `uuid` | NOT NULL FK `knowledge_bases(id) ON DELETE CASCADE` | |
| `from_document_id` | `uuid` | NOT NULL FK `documents(id) ON DELETE CASCADE` | 发起 import 的文件 |
| `specifier` | `text` | NOT NULL | 原始模块说明符（如 `./citation-registry.js` / `langchain`） |
| `imported_names` | `text[]` | NULL | 具名导入（`*` 或默认导入记为 `default`） |
| `resolved_document_id` | `uuid` | NULL FK `documents(id) ON DELETE SET NULL` | 解析到的本地文件（相对路径解析成功时） |
| `is_type_only` | `boolean` | NOT NULL DEFAULT false | TS `import type` / `export type` |
| `line` | `integer` | NULL | import 语句所在行 |

索引：`code_imports_from_idx (from_document_id)`、`code_imports_kb_idx (kb_id)`。

## 2. 关系

```
knowledge_bases 1 ── 0..1 code_repositories
knowledge_bases 1 ── N documents (source_type='github' 时为代码文件)
knowledge_bases 1 ── N chunks
documents 1 ── N chunks 1 ── N code_symbols (chunk_id 指向定义所在切片)
documents 1 ── N code_imports (from_document_id → resolved_document_id 可指向 documents)
```

## 3. 迁移与兼容

- 迁移文件：`apps/api/drizzle/0001_code_kb.sql`（由 `pnpm db:generate` 生成后检查）。
- 所有新增列均可空或带默认值：既有 001 数据、接口与测试无需回填，`knowledge_bases.type` 默认 `'document'`、`documents.source_type` 默认 `'upload'`。
- 删除路径：
  - 删除知识库：FK 级联删除 `code_repositories` → `documents` → `chunks`/`code_symbols`/`code_imports`；不触碰用户上传目录（仅当 `source_type='upload'` 时才清理磁盘文件）。
  - 同步删除文件：删除对应 `documents` 行（级联 chunks/symbols/imports；`citations.chunk_id` 置 NULL、快照字段保留）。
- `knowledge_bases` 统计聚合（`documentCount` / `readyDocumentCount`）直接沿用 `documents` 聚合，代码文件计入其中；另在 `CodeRepository` 上冗余 `file_count` / `chunk_count` 便于详情页展示。
