import { z } from 'zod';
import type { User } from '../../db/schema.js';
import type { UserRole } from '../../plugins/auth.js';

export const userDtoSchema = z.object({
  id: z.uuid(),
  email: z.email(),
  name: z.string(),
  role: z.enum(['admin', 'member']),
  isActive: z.boolean(),
  createdAt: z.iso.datetime(),
});

export type UserDto = z.infer<typeof userDtoSchema>;

export function toUserDto(row: User): UserDto {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as UserRole,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
  };
}
