import { fileURLToPath, pathToFileURL } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDb } from './client.js';

export async function runMigrations(databaseUrl?: string): Promise<void> {
  const { db, client } = createDb(databaseUrl);
  try {
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
    });
  } finally {
    await client.end({ timeout: 5 });
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runMigrations()
    .then(() => {
      console.log('Migrations applied.');
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
