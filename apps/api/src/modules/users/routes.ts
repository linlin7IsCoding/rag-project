import { hash } from '@node-rs/argon2';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import type { UserRole } from '../../plugins/auth.js';
import { toUserDto, userDtoSchema } from './dto.js';

const roleSchema = z.enum(['admin', 'member']);

const createUserBodySchema = z.object({
  email: z.email(),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(8),
  role: roleSchema,
});

const updateUserBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    role: roleSchema.optional(),
    isActive: z.boolean().optional(),
    password: z.string().min(8).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: '至少提供一个要修改的字段' });

const userParamsSchema = z.object({
  userId: z.uuid(),
});

const userRoutes: FastifyPluginAsyncZod = async (app) => {
  const adminOnly = { preHandler: [app.authenticate, app.requireAdmin] };

  app.get(
    '/',
    {
      ...adminOnly,
      schema: {
        tags: ['users'],
        summary: '用户列表（admin）',
        response: {
          200: z.array(userDtoSchema),
        },
      },
    },
    async () => {
      const rows = await app.db.select().from(users).orderBy(asc(users.createdAt));
      return rows.map(toUserDto);
    },
  );

  app.post(
    '/',
    {
      ...adminOnly,
      schema: {
        tags: ['users'],
        summary: '创建用户（admin）',
        body: createUserBodySchema,
        response: {
          201: userDtoSchema,
        },
      },
    },
    async (request, reply) => {
      const email = request.body.email.trim().toLowerCase();

      const [existing] = await app.db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`)
        .limit(1);
      if (existing) {
        throw AppError.conflict('该邮箱已存在');
      }

      const passwordHash = await hash(request.body.password);
      const [created] = await app.db
        .insert(users)
        .values({
          email,
          name: request.body.name,
          role: request.body.role,
          passwordHash,
        })
        .returning();

      if (!created) {
        throw AppError.conflict('创建用户失败');
      }

      void reply.status(201);
      return toUserDto(created);
    },
  );

  app.patch(
    '/:userId',
    {
      ...adminOnly,
      schema: {
        tags: ['users'],
        summary: '修改用户（admin）',
        params: userParamsSchema,
        body: updateUserBodySchema,
        response: {
          200: userDtoSchema,
        },
      },
    },
    async (request) => {
      const { userId } = request.params;
      const body = request.body;

      const [target] = await app.db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!target) {
        throw AppError.notFound('用户不存在');
      }

      if (body.isActive === false && target.id === request.authUser?.id) {
        throw AppError.badRequest('不能停用当前登录账号');
      }

      const nextRole = body.role ?? (target.role as UserRole);
      const nextIsActive = body.isActive ?? target.isActive;
      const removesActiveAdmin =
        target.role === 'admin' && target.isActive && (nextRole !== 'admin' || !nextIsActive);

      if (removesActiveAdmin) {
        const [row] = await app.db
          .select({ count: sql<number>`count(*)::int` })
          .from(users)
          .where(and(eq(users.role, 'admin'), eq(users.isActive, true), ne(users.id, target.id)));
        if ((row?.count ?? 0) === 0) {
          throw AppError.conflict('必须保留至少一个启用的管理员');
        }
      }

      const updates: Partial<typeof users.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (body.name !== undefined) updates.name = body.name;
      if (body.role !== undefined) updates.role = body.role;
      if (body.isActive !== undefined) updates.isActive = body.isActive;
      if (body.password !== undefined) updates.passwordHash = await hash(body.password);

      const [updated] = await app.db
        .update(users)
        .set(updates)
        .where(eq(users.id, userId))
        .returning();

      if (!updated) {
        throw AppError.notFound('用户不存在');
      }

      return toUserDto(updated);
    },
  );
};

export default userRoutes;
