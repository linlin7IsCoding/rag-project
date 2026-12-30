import jwt from '@fastify/jwt';
import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { env } from '../config/env.js';
import { users } from '../db/schema.js';
import { AppError } from '../lib/errors.js';

export type UserRole = 'admin' | 'member';

export interface AuthUser {
  id: string;
  role: UserRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser | null;
  }
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: UserRole };
    user: { sub: string; role: UserRole };
  }
}

export default fp(
  async (app) => {
    await app.register(jwt, {
      secret: env.JWT_SECRET,
      sign: { expiresIn: env.JWT_EXPIRES_IN },
    });

    app.decorateRequest('authUser', null);

    app.decorate('authenticate', async (request: FastifyRequest) => {
      let sub: string;
      try {
        const payload = await request.jwtVerify();
        sub = (payload as { sub: string }).sub;
      } catch {
        throw AppError.unauthorized();
      }

      const [user] = await app.db
        .select({ id: users.id, role: users.role, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, sub))
        .limit(1);

      if (!user || !user.isActive) {
        throw AppError.unauthorized('账号不存在或已停用');
      }

      request.authUser = { id: user.id, role: user.role as UserRole };
    });

    app.decorate('requireAdmin', async (request: FastifyRequest) => {
      if (!request.authUser || request.authUser.role !== 'admin') {
        throw AppError.forbidden();
      }
    });
  },
  { name: 'auth', dependencies: ['db'] },
);
