import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('../../../..', import.meta.url));
dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? 'postgres://rag:rag@localhost:5432/rag_test';
process.env.JWT_SECRET ??= 'test-secret-test-secret-123456';
process.env.LLM_PROVIDER = 'fake';
process.env.EMBEDDING_PROVIDER = 'fake';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), 'rag-api-test-uploads');
