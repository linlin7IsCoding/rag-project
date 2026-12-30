import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, resetDatabase } from './helpers/app.js';
import { bearer, createUser, login } from './helpers/factories.js';

describe('US1 admin user management', () => {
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

  async function createAndLoginAdmin(email = 'admin@example.com'): Promise<string> {
    await createUser(app, { email, role: 'admin', password: 'Password123!' });
    const { body } = await login(app, email, 'Password123!');
    return body.accessToken!;
  }

  it('requires authentication and admin role for user management', async () => {
    const adminToken = await createAndLoginAdmin();
    await createUser(app, { email: 'member@example.com', password: 'Password123!' });
    const memberLogin = await login(app, 'member@example.com', 'Password123!');
    const memberToken = memberLogin.body.accessToken!;

    const anonymous = await app.inject({ method: 'GET', url: '/api/users' });
    expect(anonymous.statusCode).toBe(401);

    const forbiddenRequests = [
      { method: 'GET' as const, url: '/api/users' },
      {
        method: 'POST' as const,
        url: '/api/users',
        payload: {
          email: 'x@example.com',
          name: 'X',
          password: 'Password123!',
          role: 'member',
        },
      },
      {
        method: 'PATCH' as const,
        url: `/api/users/${memberLogin.body.user!.id}`,
        payload: { name: 'Renamed' },
      },
    ];

    for (const request of forbiddenRequests) {
      const res = await app.inject({ ...request, headers: bearer(memberToken) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }

    const list = await app.inject({
      method: 'GET',
      url: '/api/users',
      headers: bearer(adminToken),
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(2);
  });

  it('lets admin create a member who can log in but cannot manage users', async () => {
    const adminToken = await createAndLoginAdmin();

    const created = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: bearer(adminToken),
      payload: {
        email: 'New.Member@Example.com',
        name: '新成员',
        password: 'Member@12345',
        role: 'member',
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      email: 'new.member@example.com',
      name: '新成员',
      role: 'member',
      isActive: true,
    });
    expect(created.json()).not.toHaveProperty('passwordHash');

    const memberLogin = await login(app, 'new.member@example.com', 'Member@12345');
    expect(memberLogin.res.statusCode).toBe(200);
    expect(memberLogin.body.user).toMatchObject({ role: 'member', isActive: true });

    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/users',
      headers: bearer(memberLogin.body.accessToken!),
    });
    expect(forbidden.statusCode).toBe(403);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: bearer(adminToken),
      payload: {
        email: 'NEW.MEMBER@example.com',
        name: '重复',
        password: 'Member@12345',
        role: 'member',
      },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'CONFLICT' } });

    const shortPassword = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: bearer(adminToken),
      payload: { email: 'y@example.com', name: 'Y', password: 'short', role: 'member' },
    });
    expect(shortPassword.statusCode).toBe(400);
    expect(shortPassword.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('lets admin deactivate, reactivate, reset password and change role', async () => {
    const adminToken = await createAndLoginAdmin();
    const member = await createUser(app, {
      email: 'member@example.com',
      password: 'Password123!',
    });
    const memberLogin = await login(app, 'member@example.com', 'Password123!');
    const memberToken = memberLogin.body.accessToken!;

    const deactivate = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      headers: bearer(adminToken),
      payload: { isActive: false },
    });
    expect(deactivate.statusCode).toBe(200);
    expect(deactivate.json()).toMatchObject({ isActive: false });

    const meAfterDeactivate = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(memberToken),
    });
    expect(meAfterDeactivate.statusCode).toBe(401);

    const loginAfterDeactivate = await login(app, 'member@example.com', 'Password123!');
    expect(loginAfterDeactivate.res.statusCode).toBe(401);

    const reactivate = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      headers: bearer(adminToken),
      payload: { isActive: true },
    });
    expect(reactivate.statusCode).toBe(200);
    expect(reactivate.json()).toMatchObject({ isActive: true });

    const loginAfterReactivate = await login(app, 'member@example.com', 'Password123!');
    expect(loginAfterReactivate.res.statusCode).toBe(200);

    const resetPassword = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      headers: bearer(adminToken),
      payload: { password: 'NewPassword@123' },
    });
    expect(resetPassword.statusCode).toBe(200);

    expect((await login(app, 'member@example.com', 'Password123!')).res.statusCode).toBe(401);
    const loginWithNewPassword = await login(app, 'member@example.com', 'NewPassword@123');
    expect(loginWithNewPassword.res.statusCode).toBe(200);

    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      headers: bearer(adminToken),
      payload: { role: 'admin' },
    });
    expect(promote.statusCode).toBe(200);
    expect(promote.json()).toMatchObject({ role: 'admin' });

    // Role is checked against the database on each request, so the old token gains admin access.
    const listAsNewAdmin = await app.inject({
      method: 'GET',
      url: '/api/users',
      headers: bearer(loginWithNewPassword.body.accessToken!),
    });
    expect(listAsNewAdmin.statusCode).toBe(200);
  });

  it('prevents self-deactivation and removing the last active admin', async () => {
    const adminToken = await createAndLoginAdmin();
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(adminToken),
    });
    const adminId = me.json().id as string;

    const selfDeactivate = await app.inject({
      method: 'PATCH',
      url: `/api/users/${adminId}`,
      headers: bearer(adminToken),
      payload: { isActive: false },
    });
    expect(selfDeactivate.statusCode).toBe(400);
    expect(selfDeactivate.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR', message: '不能停用当前登录账号' },
    });

    const selfDemote = await app.inject({
      method: 'PATCH',
      url: `/api/users/${adminId}`,
      headers: bearer(adminToken),
      payload: { role: 'member' },
    });
    expect(selfDemote.statusCode).toBe(409);
    expect(selfDemote.json()).toMatchObject({
      error: { code: 'CONFLICT', message: '必须保留至少一个启用的管理员' },
    });

    const secondAdmin = await createUser(app, {
      email: 'admin2@example.com',
      role: 'admin',
      password: 'Password123!',
    });
    const demoteOther = await app.inject({
      method: 'PATCH',
      url: `/api/users/${secondAdmin.id}`,
      headers: bearer(adminToken),
      payload: { role: 'member' },
    });
    expect(demoteOther.statusCode).toBe(200);
    expect(demoteOther.json()).toMatchObject({ role: 'member' });
  });

  it('returns 404 for unknown users and 400 for empty patches', async () => {
    const adminToken = await createAndLoginAdmin();

    const notFound = await app.inject({
      method: 'PATCH',
      url: '/api/users/00000000-0000-4000-8000-000000000000',
      headers: bearer(adminToken),
      payload: { name: 'Nobody' },
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(adminToken),
    });
    const emptyPatch = await app.inject({
      method: 'PATCH',
      url: `/api/users/${me.json().id as string}`,
      headers: bearer(adminToken),
      payload: {},
    });
    expect(emptyPatch.statusCode).toBe(400);

    const badUuid = await app.inject({
      method: 'PATCH',
      url: '/api/users/not-a-uuid',
      headers: bearer(adminToken),
      payload: { name: 'X' },
    });
    expect(badUuid.statusCode).toBe(400);
  });
});
