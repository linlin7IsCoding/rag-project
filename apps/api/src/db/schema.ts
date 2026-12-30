import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const vector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return 'vector(1024)';
  },
  toDriver(value) {
    return `[${value.join(',')}]`;
  },
  fromDriver(value) {
    return JSON.parse(value) as number[];
  },
});

export const tsvector = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'tsvector';
  },
});

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('member'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email_lower_uq').on(sql`lower(${t.email})`),
    check('users_role_check', sql`${t.role} in ('admin', 'member')`),
  ],
);

export const knowledgeBases = pgTable(
  'knowledge_bases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description'),
    type: text('type').notNull().default('document'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('knowledge_bases_name_lower_uq').on(sql`lower(${t.name})`),
    check('knowledge_bases_type_check', sql`${t.type} in ('document', 'code')`),
  ],
);

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    contentHash: text('content_hash').notNull(),
    storagePath: text('storage_path').notNull(),
    status: text('status').notNull().default('pending'),
    errorMessage: text('error_message'),
    chunkCount: integer('chunk_count').notNull().default(0),
    pageCount: integer('page_count'),
    sourceType: text('source_type').notNull().default('upload'),
    rawContent: text('raw_content'),
    lineCount: integer('line_count'),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('documents_kb_hash_uq').on(t.kbId, t.contentHash),
    index('documents_kb_created_idx').on(t.kbId, t.createdAt),
    index('documents_status_idx').on(t.status),
    check(
      'documents_status_check',
      sql`${t.status} in ('pending', 'processing', 'ready', 'failed')`,
    ),
    check('documents_source_type_check', sql`${t.sourceType} in ('upload', 'github')`),
  ],
);

export const chunks = pgTable(
  'chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    content: text('content').notNull(),
    contentTsv: tsvector('content_tsv').notNull(),
    tokenCount: integer('token_count').notNull(),
    page: integer('page'),
    headingPath: text('heading_path'),
    language: text('language'),
    symbolName: text('symbol_name'),
    symbolKind: text('symbol_kind'),
    startLine: integer('start_line'),
    endLine: integer('end_line'),
    embedding: vector('embedding').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('chunks_document_chunk_index_uq').on(t.documentId, t.chunkIndex),
    index('chunks_kb_id_idx').on(t.kbId),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('新对话'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('conversations_user_updated_idx').on(t.userId, t.updatedAt)],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    status: text('status').notNull().default('completed'),
    model: text('model'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('messages_conversation_created_idx').on(t.conversationId, t.createdAt),
    check('messages_role_check', sql`${t.role} in ('user', 'assistant')`),
    check(
      'messages_status_check',
      sql`${t.status} in ('completed', 'interrupted', 'failed')`,
    ),
  ],
);

export const citations = pgTable(
  'citations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    chunkId: uuid('chunk_id').references(() => chunks.id, { onDelete: 'set null' }),
    documentId: uuid('document_id'),
    documentName: text('document_name').notNull(),
    page: integer('page'),
    headingPath: text('heading_path'),
    startLine: integer('start_line'),
    endLine: integer('end_line'),
    snippet: text('snippet').notNull(),
    rank: integer('rank').notNull(),
    score: real('score').notNull(),
  },
  (t) => [
    index('citations_message_idx').on(t.messageId),
    uniqueIndex('citations_message_rank_uq').on(t.messageId, t.rank),
  ],
);

export const codeRepositories = pgTable(
  'code_repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    repoUrl: text('repo_url').notNull(),
    owner: text('owner').notNull(),
    name: text('name').notNull(),
    ref: text('ref'),
    currentCommitSha: text('current_commit_sha'),
    status: text('status').notNull().default('pending'),
    errorMessage: text('error_message'),
    fileCount: integer('file_count').notNull().default(0),
    chunkCount: integer('chunk_count').notNull().default(0),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('code_repositories_kb_uq').on(t.kbId),
    index('code_repositories_status_idx').on(t.status),
    check(
      'code_repositories_status_check',
      sql`${t.status} in ('pending', 'syncing', 'ready', 'failed')`,
    ),
  ],
);

export const codeSymbols = pgTable(
  'code_symbols',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    chunkId: uuid('chunk_id')
      .notNull()
      .references(() => chunks.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    qualifiedName: text('qualified_name').notNull(),
    kind: text('kind').notNull(),
    language: text('language').notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('code_symbols_kb_name_idx').on(t.kbId, sql`lower(${t.name})`),
    index('code_symbols_kb_qualified_idx').on(t.kbId, sql`lower(${t.qualifiedName})`),
    index('code_symbols_document_idx').on(t.documentId),
  ],
);

export const codeImports = pgTable(
  'code_imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kbId: uuid('kb_id')
      .notNull()
      .references(() => knowledgeBases.id, { onDelete: 'cascade' }),
    fromDocumentId: uuid('from_document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    specifier: text('specifier').notNull(),
    importedNames: text('imported_names').array(),
    resolvedDocumentId: uuid('resolved_document_id').references(() => documents.id, {
      onDelete: 'set null',
    }),
    isTypeOnly: boolean('is_type_only').notNull().default(false),
    line: integer('line'),
  },
  (t) => [
    index('code_imports_from_idx').on(t.fromDocumentId),
    index('code_imports_kb_idx').on(t.kbId),
  ],
);

export const usersRelations = relations(users, ({ many }) => ({
  knowledgeBases: many(knowledgeBases),
  conversations: many(conversations),
}));

export const knowledgeBasesRelations = relations(knowledgeBases, ({ one, many }) => ({
  createdByUser: one(users, {
    fields: [knowledgeBases.createdBy],
    references: [users.id],
  }),
  documents: many(documents),
  chunks: many(chunks),
  codeRepository: one(codeRepositories),
  codeSymbols: many(codeSymbols),
  codeImports: many(codeImports),
}));

export const codeRepositoriesRelations = relations(codeRepositories, ({ one }) => ({
  knowledgeBase: one(knowledgeBases, {
    fields: [codeRepositories.kbId],
    references: [knowledgeBases.id],
  }),
}));

export const codeSymbolsRelations = relations(codeSymbols, ({ one }) => ({
  document: one(documents, {
    fields: [codeSymbols.documentId],
    references: [documents.id],
  }),
  chunk: one(chunks, {
    fields: [codeSymbols.chunkId],
    references: [chunks.id],
  }),
}));

export const documentsRelations = relations(documents, ({ one, many }) => ({
  knowledgeBase: one(knowledgeBases, {
    fields: [documents.kbId],
    references: [knowledgeBases.id],
  }),
  uploadedByUser: one(users, {
    fields: [documents.uploadedBy],
    references: [users.id],
  }),
  chunks: many(chunks),
}));

export const chunksRelations = relations(chunks, ({ one }) => ({
  document: one(documents, {
    fields: [chunks.documentId],
    references: [documents.id],
  }),
  knowledgeBase: one(knowledgeBases, {
    fields: [chunks.kbId],
    references: [knowledgeBases.id],
  }),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  user: one(users, { fields: [conversations.userId], references: [users.id] }),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one, many }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  citations: many(citations),
}));

export const citationsRelations = relations(citations, ({ one }) => ({
  message: one(messages, { fields: [citations.messageId], references: [messages.id] }),
  chunk: one(chunks, { fields: [citations.chunkId], references: [chunks.id] }),
}));

export type User = typeof users.$inferSelect;
export type KnowledgeBase = typeof knowledgeBases.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;
export type Chunk = typeof chunks.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Citation = typeof citations.$inferSelect;
export type CodeRepository = typeof codeRepositories.$inferSelect;
export type CodeSymbol = typeof codeSymbols.$inferSelect;
export type CodeImport = typeof codeImports.$inferSelect;
