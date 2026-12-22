import { z } from 'zod';
import { AgentIdSchema } from './agent.js';
import { MemoryKindSchema } from './memory.js';

/** What teammates shared, as received from the server and kept in the local copy. */
const timestamp = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());

export const TeamRoleSchema = z.enum(['owner', 'member', 'viewer']);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const TeamMemberSchema = z.object({ user_id: z.string(), name: z.string() });
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamSessionSchema = z.object({
  owner_id: z.string(),
  id: z.string(),
  agent_id: AgentIdSchema,
  title: z.string(),
  git_branch: z.string().nullable(),
  updated_at: timestamp.nullable(),
  messages: z.number().int(),
  shared_at: timestamp,
});
export type TeamSession = z.infer<typeof TeamSessionSchema>;

export const TeamMemorySchema = z.object({
  owner_id: z.string(),
  id: z.string(),
  project_id: z.string(),
  kind: MemoryKindSchema,
  title: z.string(),
  body: z.string(),
  created_by: z.string(),
  created_at: timestamp,
  workspace_wide: z.boolean(),
});
export type TeamMemory = z.infer<typeof TeamMemorySchema>;

export const TeamTaskSchema = z.object({
  key: z.string(),
  title: z.string(),
  claimed_by: z.string().nullable(),
  agent: z.string().nullable(),
  git_branch: z.string().nullable(),
  claimed_at: timestamp.nullable(),
  done_at: timestamp.nullable(),
});
export type TeamTask = z.infer<typeof TeamTaskSchema>;

export const TeamActivitySchema = z.object({
  user_id: z.string(),
  agents: z.array(z.string()),
  git_branch: z.string().nullable(),
  files: z.array(z.string()),
  seen_at: timestamp,
});
export type TeamActivity = z.infer<typeof TeamActivitySchema>;

export const TeamMessageSchema = z.object({
  id: z.string(),
  ordinal: z.number().int(),
  role: z.enum(['user', 'assistant']),
  body: z.string(),
  sent_at: timestamp,
});
export type TeamMessage = z.infer<typeof TeamMessageSchema>;

/** Asked for by an assistant, carried out by the IDE, which alone can reach the server. */
export const TaskActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('claim'),
    key: z.string(),
    title: z.string(),
    agent: z.string(),
    gitBranch: z.string().nullable(),
  }),
  z.object({ type: z.literal('release'), key: z.string(), done: z.boolean() }),
]);
export type TaskAction = z.infer<typeof TaskActionSchema>;

export const TaskOutcomeSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
});
export type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;
