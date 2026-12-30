import { verify } from '@node-rs/argon2';
import { eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import type { UserRole } from '../../plugins/auth.js';
import { toUserDto, userDtoSchema } from '../users/dto.js';

const loginBodySchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});

const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/auth/login',
    {
      config: {
        rateLimit: { max: 10, timeWindow: '1 minute' },
      },
      schema: {
        tags: ['auth'],
        summary: '邮箱密码登录',
        body: loginBodySchema,
        response: {
          200: z.object({
            accessToken: z.string(),
            user: userDtoSchema,
          }),
        },
      },
    },
    async (request, reply) => {
      const email = request.body.email.trim().toLowerCase();
      const invalidCredentials = () => AppError.unauthorized('邮箱或密码错误');

      const [user] = await app.db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`)
        .limit(1);

      if (!user || !user.isActive) {
        throw invalidCredentials();
      }

      const passwordOk = await verify(user.passwordHash, request.body.password).catch(() => false);
      if (!passwordOk) {
        throw invalidCredentials();
      }

      const accessToken = await reply.jwtSign({
        sub: user.id,
        role: user.role as UserRole,
      });

      return { accessToken, user: toUserDto(user) };
    },
  );

  app.get(
    '/auth/me',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['auth'],
        summary: '当前登录用户',
        response: {
          200: userDtoSchema,
        },
      },
    },
    async (request) => {
      const authUser = request.authUser!;
      const [user] = await app.db.select().from(users).where(eq(users.id, authUser.id)).limit(1);
      if (!user) {
        throw AppError.unauthorized();
      }
      return toUserDto(user);
    },
  );
};

export default authRoutes;
