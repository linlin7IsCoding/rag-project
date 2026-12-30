import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const rootEnvPath = fileURLToPath(new URL('../../../../.env', import.meta.url));
dotenv.config({ path: [path.resolve(process.cwd(), '.env'), rootEnvPath], quiet: true });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1).default('postgres://rag:rag@localhost:5432/rag'),
    JWT_SECRET: z.string().min(16),
    JWT_EXPIRES_IN: z.string().default('7d'),
    CORS_ORIGIN: z.string().default('http://localhost:5173'),

    DEEPSEEK_API_KEY: z.string().default(''),
    DEEPSEEK_BASE_URL: z.url().default('https://api.deepseek.com'),
    DEEPSEEK_MODEL: z.string().default('deepseek-chat'),

    SILICONFLOW_API_KEY: z.string().default(''),
    SILICONFLOW_BASE_URL: z.url().default('https://api.siliconflow.cn/v1'),
    EMBEDDING_MODEL: z.string().default('BAAI/bge-m3'),
    EMBEDDING_DIM: z.coerce.number().int().positive().default(1024),

    ADMIN_EMAIL: z.email().optional(),
    ADMIN_PASSWORD: z.string().min(8).optional(),

    UPLOAD_DIR: z.string().default('./data/uploads'),
    MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(50 * 1024 * 1024),

    CHUNK_TARGET_TOKENS: z.coerce.number().int().positive().default(500),
    CHUNK_MAX_TOKENS: z.coerce.number().int().positive().default(800),
    CHUNK_OVERLAP_TOKENS: z.coerce.number().int().nonnegative().default(80),
    RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(10).default(6),
    RETRIEVAL_DENSE_TOP: z.coerce.number().int().min(1).max(100).default(20),
    RETRIEVAL_SPARSE_TOP: z.coerce.number().int().min(1).max(100).default(20),
    RRF_K: z.coerce.number().int().positive().default(60),
    HISTORY_WINDOW: z.coerce.number().int().positive().default(10),

    AGENT_MAX_SEARCH_CALLS: z.coerce.number().int().positive().default(2),
    AGENT_RECURSION_LIMIT: z.coerce.number().int().positive().default(24),

    GITHUB_TOKEN: z.string().default(''),
    GITHUB_API_BASE_URL: z.url().default('https://api.github.com'),
    GITHUB_TARBALL_BASE_URL: z.url().default('https://codeload.github.com'),
    CODE_MAX_FILE_BYTES: z.coerce.number().int().positive().default(200 * 1024),
    CODE_MAX_FILES: z.coerce.number().int().positive().default(1000),
    CODE_MAX_TOTAL_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),
    CODE_MAX_TARBALL_BYTES: z.coerce.number().int().positive().default(100 * 1024 * 1024),
    CODE_READ_MAX_LINES: z.coerce.number().int().positive().default(200),
    AGENT_MAX_CODE_READS: z.coerce.number().int().positive().default(4),

    LLM_PROVIDER: z.enum(['deepseek', 'fake']).default('deepseek'),
    EMBEDDING_PROVIDER: z.enum(['siliconflow', 'fake']).default('siliconflow'),
  })
  .refine((v) => v.EMBEDDING_DIM === 1024, {
    message: 'EMBEDDING_DIM 必须为 1024（与 chunks.embedding vector(1024) 列一致）',
    path: ['EMBEDDING_DIM'],
  });

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('环境变量配置无效：');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  process.exit(1);
}

export const env: Env = parsed.data;
