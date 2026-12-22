import { z } from 'zod';
import { SCHEMA_VERSION } from './ids.js';
import { OwnershipSchema } from './ownership.js';

export const MemoryKindSchema = z.enum([
  'decision',
  'fact',
  'bug-resolution',
  'convention',
  'task',
  'failed-approach',
  'handoff',
]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

/** Curated project knowledge, deliberately separate from raw conversation events. */
export const MemorySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string(),
  projectId: z.string(),
  kind: MemoryKindSchema,
  title: z.string().min(1),
  body: z.string(),
  /** Self-reported name of the client that wrote it. Informational, not authenticated. */
  createdBy: z.string().min(1),
  createdAt: z.iso.datetime(),
  ownership: OwnershipSchema,
});
export type Memory = z.infer<typeof MemorySchema>;
