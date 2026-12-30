import 'dotenv/config';
import postgres from 'postgres';
import { runMigrations } from '../src/db/migrate.js';

const testUrl = process.env.DATABASE_URL_TEST ?? 'postgres://rag:rag@localhost:5432/rag_test';
const url = new URL(testUrl);
const dbName = url.pathname.replace(/^\//, '');

if (!/^[a-zA-Z0-9_]+$/.test(dbName)) {
  throw new Error(`非法的测试库名: ${dbName}`);
}

const adminUrl = new URL(testUrl);
adminUrl.pathname = '/postgres';

const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
const existing = await admin`select 1 from pg_database where datname = ${dbName}`;
if (existing.length === 0) {
  await admin.unsafe(`create database "${dbName}"`);
  console.log(`Created test database ${dbName}`);
}
await admin.end({ timeout: 5 });

await runMigrations(testUrl);
console.log('Test database migrated.');
