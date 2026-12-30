CREATE TABLE "code_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kb_id" uuid NOT NULL,
	"from_document_id" uuid NOT NULL,
	"specifier" text NOT NULL,
	"imported_names" text[],
	"resolved_document_id" uuid,
	"is_type_only" boolean DEFAULT false NOT NULL,
	"line" integer
);
--> statement-breakpoint
CREATE TABLE "code_repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kb_id" uuid NOT NULL,
	"repo_url" text NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"ref" text,
	"current_commit_sha" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"file_count" integer DEFAULT 0 NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_repositories_status_check" CHECK ("code_repositories"."status" in ('pending', 'syncing', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "code_symbols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kb_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"chunk_id" uuid NOT NULL,
	"name" text NOT NULL,
	"qualified_name" text NOT NULL,
	"kind" text NOT NULL,
	"language" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "symbol_name" text;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "symbol_kind" text;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "start_line" integer;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "end_line" integer;--> statement-breakpoint
ALTER TABLE "citations" ADD COLUMN "start_line" integer;--> statement-breakpoint
ALTER TABLE "citations" ADD COLUMN "end_line" integer;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "source_type" text DEFAULT 'upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "raw_content" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "line_count" integer;--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD COLUMN "type" text DEFAULT 'document' NOT NULL;--> statement-breakpoint
ALTER TABLE "code_imports" ADD CONSTRAINT "code_imports_kb_id_knowledge_bases_id_fk" FOREIGN KEY ("kb_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_imports" ADD CONSTRAINT "code_imports_from_document_id_documents_id_fk" FOREIGN KEY ("from_document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_imports" ADD CONSTRAINT "code_imports_resolved_document_id_documents_id_fk" FOREIGN KEY ("resolved_document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repositories" ADD CONSTRAINT "code_repositories_kb_id_knowledge_bases_id_fk" FOREIGN KEY ("kb_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repositories" ADD CONSTRAINT "code_repositories_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_symbols" ADD CONSTRAINT "code_symbols_kb_id_knowledge_bases_id_fk" FOREIGN KEY ("kb_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_symbols" ADD CONSTRAINT "code_symbols_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_symbols" ADD CONSTRAINT "code_symbols_chunk_id_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "code_imports_from_idx" ON "code_imports" USING btree ("from_document_id");--> statement-breakpoint
CREATE INDEX "code_imports_kb_idx" ON "code_imports" USING btree ("kb_id");--> statement-breakpoint
CREATE UNIQUE INDEX "code_repositories_kb_uq" ON "code_repositories" USING btree ("kb_id");--> statement-breakpoint
CREATE INDEX "code_repositories_status_idx" ON "code_repositories" USING btree ("status");--> statement-breakpoint
CREATE INDEX "code_symbols_kb_name_idx" ON "code_symbols" USING btree ("kb_id",lower("name"));--> statement-breakpoint
CREATE INDEX "code_symbols_kb_qualified_idx" ON "code_symbols" USING btree ("kb_id",lower("qualified_name"));--> statement-breakpoint
CREATE INDEX "code_symbols_document_idx" ON "code_symbols" USING btree ("document_id");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_source_type_check" CHECK ("documents"."source_type" in ('upload', 'github'));--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD CONSTRAINT "knowledge_bases_type_check" CHECK ("knowledge_bases"."type" in ('document', 'code'));