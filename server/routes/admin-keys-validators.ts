import { z } from 'zod';
import { ADMIN_SCOPES } from '../core/admin-scopes.js';

export const adminScopeEnum = z.enum(ADMIN_SCOPES);

export const createAdminKeySchema = z.object({
  name: z.string().trim().min(1, '请输入 Admin Key 名称').max(80),
  scopes: z.array(adminScopeEnum).max(ADMIN_SCOPES.length).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
});

export type CreateAdminKeyBody = z.infer<typeof createAdminKeySchema>;
