import { hash } from '@node-rs/argon2';
import type { FastifyInstance } from 'fastify';
import { users } from '../../src/db/schema.js';

export interface CreateUserInput {
  email: string;
  name?: string;
  password?: string;
  role?: 'admin' | 'member';
  isActive?: boolean;
}

export async function createUser(app: FastifyInstance, input: CreateUserInput) {
  const password = input.password ?? 'Password123!';
  const passwordHash = await hash(password);
  const [user] = await app.db
    .insert(users)
    .values({
      email: input.email.toLowerCase(),
      name: input.name ?? (input.email.split('@')[0] ?? 'User'),
      role: input.role ?? 'member',
      isActive: input.isActive ?? true,
      passwordHash,
    })
    .returning();

  if (!user) throw new Error('failed to create test user');
  return { ...user, password };
}

function randomIp(): string {
  const octet = () => Math.floor(Math.random() * 250) + 1;
  return `10.${octet()}.${octet()}.${octet()}`;
}

export interface LoginBody {
  accessToken?: string;
  user?: {
    id: string;
    email: string;
    name: string;
    role: 'admin' | 'member';
    isActive: boolean;
    createdAt: string;
  };
  error?: { code: string; message: string };
}

export async function login(
  app: FastifyInstance,
  email: string,
  password: string,
  remoteAddress: string = randomIp(),
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
    remoteAddress,
  });
  return { res, body: res.json() as LoginBody };
}

export function bearer(accessToken: string): Record<string, string> {
  return { authorization: `Bearer ${accessToken}` };
}

export function multipartFile(
  fieldName: string,
  filename: string,
  content: Buffer,
  contentType: string,
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----ragtest${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, content, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}
