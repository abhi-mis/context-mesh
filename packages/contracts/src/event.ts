import { z } from 'zod';
import { AgentIdSchema } from './agent.js';
import { SCHEMA_VERSION } from './ids.js';

/** Where an event came from, precise enough to locate the original record. */
export const ProvenanceSchema = z.object({
  agentId: AgentIdSchema,
  agentVersion: z.string().nullable(),
  adapterVersion: z.string(),
  nativeSessionId: z.string().min(1),
  nativeRecordId: z.string().min(1),
  sourcePath: z.string().min(1),
  /** Adapter-defined, monotonically increasing position in the source. */
  sourcePosition: z.number().int().nonnegative(),
  /** Index of this event within its source record. */
  blockIndex: z.number().int().nonnegative(),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

const eventBase = {
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  sessionId: z.string().min(1),
  /** Normalized to UTC so that lexical order equals chronological order. */
  timestamp: z.iso.datetime(),
  text: z.string(),
  /** True if `text` was shortened or omitted by the storage policy. */
  truncated: z.boolean(),
  provenance: ProvenanceSchema,
};

export const AgentEventSchema = z.discriminatedUnion('type', [
  z.object({ ...eventBase, type: z.literal('message.user') }),
  z.object({ ...eventBase, type: z.literal('message.assistant'), model: z.string().nullable() }),
  z.object({
    ...eventBase,
    type: z.literal('tool.call'),
    toolName: z.string(),
    toolUseId: z.string(),
    filePaths: z.array(z.string()),
  }),
  z.object({
    ...eventBase,
    type: z.literal('tool.result'),
    toolUseId: z.string(),
    isError: z.boolean(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;
export type AgentEventType = AgentEvent['type'];

/** Conversation-only projection of an event, without tool traffic. */
export const ConversationMessageSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  timestamp: z.iso.datetime(),
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;
