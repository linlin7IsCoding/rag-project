import { hash } from '@node-rs/argon2';
import { eq, sql } from 'drizzle-orm';
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { createDb } from './client.js';
import { users } from './schema.js';

export interface SeedAdminOptions {
  email?: string;
  password?: string;
  name?: string;
}

export async function seedAdmin(options: SeedAdminOptions = {}): Promise<'created' | 'updated'> {
  const email = (options.email ?? env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = options.password ?? env.ADMIN_PASSWORD ?? '';

  if (!email) throw new Error('ADMIN_EMAIL 未配置');
  if (password.length < 8) throw new Error('ADMIN_PASSWORD 未配置或长度不足 8 位');

  const passwordHash = await hash(password);
  const { db, client } = createDb();

  try {
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1);

    const current = existing[0];
    if (current) {
      await db
        .update(users)
        .set({ role: 'admin', isActive: true, passwordHash, updatedAt: new Date() })
        .where(eq(users.id, current.id));
      return 'updated';
    }

    await db.insert(users).values({
      email,
      name: options.name ?? 'Administrator',
      role: 'admin',
      passwordHash,
    });
    return 'created';
  } finally {
    await client.end({ timeout: 5 });
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  seedAdmin()
    .then((result) => {
      console.log(
        result === 'created' ? 'Admin user created.' : 'Existing user updated as admin.',
      );
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
