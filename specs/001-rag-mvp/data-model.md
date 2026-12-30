# Data Model: RAG 知识库问答系统 MVP

**Feature**: 001-rag-mvp | **Date**: 2026-12-30

数据库：PostgreSQL 17 + `pgvector` 扩展。所有主键为 `uuid`（`gen_random_uuid()`），时间戳为 `timestamptz`。枚举以 `text + CHECK` 约束表达（应用层同时用 Zod 校验）。

## ER Diagram

```mermaid
erDiagram
    users ||--o{ knowledge_bases : "creates"
    users ||--o{ documents : "uploads"
    users ||--o{ conversations : "owns"
    knowledge_bases ||--o{ documents : "contains"
    knowledge_bases ||--o{ chunks : "denormalized kb_id"
    documents ||--o{ chunks : "split into"
    conversations ||--o{ messages : "has"
    messages ||--o{ citations : "cites"
    chunks ||--o{ citations : "referenced by (set null)"
```

## Tables

### users

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK, default gen_random_uuid() | |
| email | text | NOT NULL, UNIQUE (lower(email)) | 登录名 |
| name | text | NOT NULL | 显示名 |
| password_hash | text | NOT NULL | Argon2id 哈希 |
| role | text | NOT NULL DEFAULT 'member', CHECK IN ('admin','member') | 角色 |
| is_active | boolean | NOT NULL DEFAULT true | 停用后禁止登录并拒绝既有 token |
| created_at | timestamptz | NOT NULL DEFAULT now() | |
| updated_at | timestamptz | NOT NULL DEFAULT now() | |

索引：`UNIQUE (lower(email))`。

### knowledge_bases

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | |
| name | text | NOT NULL | 唯一（忽略大小写）：`UNIQUE (lower(name))` |
| description | text | NULL | |
| created_by | uuid | NOT NULL FK → users.id ON DELETE RESTRICT | |
| created_at | timestamptz | NOT NULL DEFAULT now() | |
| updated_at | timestamptz | NOT NULL DEFAULT now() | |

### documents

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | |
| kb_id | uuid | NOT NULL FK → knowledge_bases.id ON DELETE CASCADE | |
| filename | text | NOT NULL | 原始文件名（仅展示） |
| mime_type | text | NOT NULL | `application/pdf` 或 docx MIME |
| size_bytes | integer | NOT NULL | |
| content_hash | text | NOT NULL | SHA-256（判重） |
| storage_path | text | NOT NULL | 相对 `UPLOAD_DIR` 的路径 |
| status | text | NOT NULL DEFAULT 'pending', CHECK IN ('pending','processing','ready','failed') | 状态机 |
| error_message | text | NULL | failed 时的可读原因 |
| chunk_count | integer | NOT NULL DEFAULT 0 | |
| page_count | integer | NULL | PDF 页数 |
| uploaded_by | uuid | NOT NULL FK → users.id ON DELETE RESTRICT | |
| created_at | timestamptz | NOT NULL DEFAULT now() | |
| updated_at | timestamptz | NOT NULL DEFAULT now() | 状态变更时更新（超时巡检依据） |
| processed_at | timestamptz | NULL | 最近一次成功完成时间 |

索引 / 约束：`UNIQUE (kb_id, content_hash)`（同库判重 FR-025）；`INDEX (kb_id, created_at)`；`INDEX (status)`（超时巡检）。

### chunks

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | |
| document_id | uuid | NOT NULL FK → documents.id ON DELETE CASCADE | |
| kb_id | uuid | NOT NULL FK → knowledge_bases.id ON DELETE CASCADE | 冗余，检索过滤用 |
| chunk_index | integer | NOT NULL | 文档内顺序，从 0 开始 |
| content | text | NOT NULL | 含标题路径前缀的正文 |
| content_tsv | tsvector | NOT NULL | `to_tsvector('simple', jieba分词后的 content)`，应用侧写入 |
| token_count | integer | NOT NULL | 估算 token 数 |
| page | integer | NULL | PDF 页码（1 起） |
| heading_path | text | NULL | DOCX 标题路径，如 `第 3 章 > 3.2 节` |
| embedding | vector(1024) | NOT NULL | BGE-M3 向量（L2 归一化） |
| created_at | timestamptz | NOT NULL DEFAULT now() | |

索引 / 约束：
- `UNIQUE (document_id, chunk_index)`
- `CREATE INDEX chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`
- `CREATE INDEX chunks_content_tsv_gin ON chunks USING gin (content_tsv)`
- `CREATE INDEX chunks_kb_id_idx ON chunks (kb_id)`

说明：`embedding` 维度与 `EMBEDDING_DIM` 绑定（默认 1024）；更换嵌入模型必须新建迁移重建列与索引，并对全部文档重新处理。

### conversations

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | |
| user_id | uuid | NOT NULL FK → users.id ON DELETE CASCADE | 归属 |
| title | text | NOT NULL DEFAULT '新对话' | 首问截断 30 字 |
| created_at | timestamptz | NOT NULL DEFAULT now() | |
| updated_at | timestamptz | NOT NULL DEFAULT now() | 新消息时更新，列表按此倒序 |

索引：`INDEX (user_id, updated_at DESC)`。

### messages

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | 与前端 UIMessage id 可保持一致 |
| conversation_id | uuid | NOT NULL FK → conversations.id ON DELETE CASCADE | |
| role | text | NOT NULL, CHECK IN ('user','assistant') | |
| content | text | NOT NULL | 完整文本 |
| status | text | NOT NULL DEFAULT 'completed', CHECK IN ('completed','interrupted','failed') | assistant 消息状态 |
| model | text | NULL | 使用的 LLM 模型名 |
| prompt_tokens | integer | NULL | |
| completion_tokens | integer | NULL | |
| error_message | text | NULL | |
| created_at | timestamptz | NOT NULL DEFAULT now() | |

索引：`INDEX (conversation_id, created_at)`。

### citations

| 列 | 类型 | 约束 / 默认 | 说明 |
|---|---|---|---|
| id | uuid | PK | |
| message_id | uuid | NOT NULL FK → messages.id ON DELETE CASCADE | |
| chunk_id | uuid | NULL FK → chunks.id ON DELETE SET NULL | 切片被删后保留快照 |
| document_id | uuid | NULL | 快照：文档 ID（不设外键，文档删除后仍保留展示） |
| document_name | text | NOT NULL | 快照：文档原始文件名 |
| page | integer | NULL | 快照：页码 |
| heading_path | text | NULL | 快照：标题路径 |
| snippet | text | NOT NULL | 快照：原文片段（≤ 300 字） |
| rank | integer | NOT NULL | 1..K，对应回答中的 `[n]` |
| score | real | NOT NULL | RRF 融合分数 |

索引：`INDEX (message_id)`；`UNIQUE (message_id, rank)`。

### pg-boss 内部 schema（由 pg-boss 自动管理，不手写迁移）

- 队列名：`document-ingest`
- 任务载荷：`{ documentId: string }`
- 选项：`retryLimit: 2`、`retryDelay: 30`（秒）、`expireInSeconds: 600`、`singletonKey: documentId`

## State Machines

### documents.status

```text
pending ──(worker 领取)──▶ processing ──(成功)──▶ ready
                              │                     │
                              │(重试耗尽/超时/失败)   │(触发重处理)
                              ▼                     ▼
                            failed ──(重试)──▶ pending / processing
```

- `pending → processing → ready | failed`；`failed → processing`（重试）；`ready → processing`（重新处理，成功后替换切片）。
- 重处理在单事务内 `DELETE chunks WHERE document_id = ?` 后插入新切片，并更新 `chunk_count/processed_at/status`。

## Initial Migration Notes（`drizzle/0000_init.sql` 要点）

```sql
CREATE EXTENSION IF NOT EXISTS vector;
-- 建表 ...
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));
CREATE UNIQUE INDEX kbs_name_lower_uq ON knowledge_bases (lower(name));
CREATE UNIQUE INDEX documents_kb_hash_uq ON documents (kb_id, content_hash);
CREATE INDEX chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX chunks_content_tsv_gin ON chunks USING gin (content_tsv);
CREATE INDEX chunks_kb_id_idx ON chunks (kb_id);
```

## Drizzle Schema 片段（示意）

```ts
import { pgTable, uuid, text, integer, boolean, timestamp, real, uniqueIndex, index, customType } from 'drizzle-orm/pg-core';

const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector(1024)',
  toDriver: (v) => `[${v.join(',')}]`,
  fromDriver: (v) => JSON.parse(v),
});

export const chunks = pgTable('chunks', {
  id: uuid('id').primaryKey().defaultRandom(),
  documentId: uuid('document_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
  kbId: uuid('kb_id').notNull().references(() => knowledgeBases.id, { onDelete: 'cascade' }),
  chunkIndex: integer('chunk_index').notNull(),
  content: text('content').notNull(),
  contentTsv: customType<{ data: string }>({ dataType: () => 'tsvector' })('content_tsv').notNull(),
  tokenCount: integer('token_count').notNull(),
  page: integer('page'),
  headingPath: text('heading_path'),
  embedding: vector('embedding').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('chunks_doc_index_uq').on(t.documentId, t.chunkIndex), index('chunks_kb_id_idx').on(t.kbId)]);
```

> HNSW 与 GIN 索引在迁移 SQL 中手写（drizzle-kit 对 pgvector 索引 opclass 的生成支持有限）。
