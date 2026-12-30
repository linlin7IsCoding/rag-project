import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { users } from '../src/db/schema.js';
import { createTestApp, resetDatabase } from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

describe('US1 auth', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetDatabase(app);
  });

  it('logs in with valid credentials and returns token + user (email case-insensitive)', async () => {
    const admin = await createUser(app, {
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      password: 'Admin@12345',
    });

    const { res, body } = await login(app, 'ADMIN@example.com', 'Admin@12345');

    expect(res.statusCode).toBe(200);
    expect(body.accessToken).toBeTypeOf('string');
    expect(body.user).toMatchObject({
      id: admin.id,
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      isActive: true,
    });
    expect(body.user).not.toHaveProperty('passwordHash');

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(body.accessToken!),
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: admin.id, email: 'admin@example.com', role: 'admin' });
  });

  it('returns the same 401 for unknown email and wrong password', async () => {
    await createUser(app, { email: 'user@example.com', password: 'Password123!' });

    const wrongPassword = await login(app, 'user@example.com', 'wrong-password');
    const unknownEmail = await login(app, 'ghost@example.com', 'wrong-password');

    expect(wrongPassword.res.statusCode).toBe(401);
    expect(unknownEmail.res.statusCode).toBe(401);
    expect(wrongPassword.body).toEqual(unknownEmail.body);
    expect(wrongPassword.body).toEqual({
      error: { code: 'UNAUTHORIZED', message: '邮箱或密码错误' },
    });
  });

  it('rejects missing, malformed and expired tokens', async () => {
    const user = await createUser(app, { email: 'exp@example.com' });

    const missing = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(missing.statusCode).toBe(401);

    const malformed = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Bearer not-a-jwt' },
    });
    expect(malformed.statusCode).toBe(401);

    const expired = app.jwt.sign({ sub: user.id, role: 'member' }, { expiresIn: '-10s' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(expired),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('rejects login and existing tokens for deactivated users', async () => {
    await createUser(app, {
      email: 'inactive@example.com',
      password: 'Password123!',
      isActive: false,
    });
    const inactiveLogin = await login(app, 'inactive@example.com', 'Password123!');
    expect(inactiveLogin.res.statusCode).toBe(401);

    const active = await createUser(app, { email: 'active@example.com', password: 'Password123!' });
    const ok = await login(app, 'active@example.com', 'Password123!');
    expect(ok.res.statusCode).toBe(200);

    await app.db.update(users).set({ isActive: false }).where(eq(users.id, active.id));

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(ok.body.accessToken!),
    });
    expect(me.statusCode).toBe(401);
  });

  it('validates the login body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'not-an-email', password: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('rate limits login to 10 attempts per minute per IP', async () => {
    await createUser(app, { email: 'rl@example.com', password: 'Password123!' });
    const ip = '203.0.113.10';

    for (let i = 0; i < 10; i += 1) {
      const { res } = await login(app, 'rl@example.com', 'wrong-password', ip);
      expect(res.statusCode).toBe(401);
    }

    const blocked = await login(app, 'rl@example.com', 'Password123!', ip);
    expect(blocked.res.statusCode).toBe(429);
    expect(blocked.body).toEqual({
      error: { code: 'TOO_MANY_REQUESTS', message: '请求过于频繁，请稍后再试' },
    });

    const otherIp = await login(app, 'rl@example.com', 'Password123!', '203.0.113.11');
    expect(otherIp.res.statusCode).toBe(200);
  });
});
