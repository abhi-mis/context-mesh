import { z } from 'zod';

export const VisibilitySchema = z.enum(['private', 'workspace']);
export type Visibility = z.infer<typeof VisibilitySchema>;

/** Everything is private to its local owner unless explicitly shared (Phase 4). */
export const OwnershipSchema = z.object({
  ownerId: z.string().min(1),
  visibility: VisibilitySchema,
});
export type Ownership = z.infer<typeof OwnershipSchema>;

export const LOCAL_PRIVATE: Ownership = { ownerId: 'local', visibility: 'private' };
