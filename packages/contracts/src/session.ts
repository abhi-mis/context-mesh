import { z } from 'zod';
import { AgentIdSchema } from './agent.js';
import { deterministicId } from './ids.js';
import { OwnershipSchema } from './ownership.js';

export const SessionSchema = z.object({
  id: z.string(),
  agentId: AgentIdSchema,
  nativeSessionId: z.string().min(1),
  projectId: z.string(),
  title: z.string().nullable(),
  cwd: z.string(),
  gitBranch: z.string().nullable(),
  agentVersion: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  ownership: OwnershipSchema,
});
export type Session = z.infer<typeof SessionSchema>;

export function sessionIdFor(agentId: string, nativeSessionId: string): string {
  return deterministicId('session', agentId, nativeSessionId);
}
