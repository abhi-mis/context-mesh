import { z } from 'zod';
import { SCHEMA_VERSION } from './ids.js';

/** Open slug rather than an enum, so new adapters do not require a contract change. */
export const AgentIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);
export type AgentId = z.infer<typeof AgentIdSchema>;

/** `unverified` means "we have not confirmed this", never "probably works". */
export const CapabilityStatusSchema = z.enum(['supported', 'unsupported', 'unverified']);
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export const AgentCapabilitiesSchema = z.object({
  sessionDiscovery: CapabilityStatusSchema,
  historicalImport: CapabilityStatusSchema,
  incrementalIngestion: CapabilityStatusSchema,
  /** The agent can notify us (e.g. through hooks) when a session changes. */
  lifecycleNotifications: CapabilityStatusSchema,
  subagentTranscripts: CapabilityStatusSchema,
});
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;

export const AgentInstallationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  agentId: AgentIdSchema,
  displayName: z.string(),
  detected: z.boolean(),
  version: z.string().nullable(),
  dataDir: z.string().nullable(),
  capabilities: AgentCapabilitiesSchema,
});
export type AgentInstallation = z.infer<typeof AgentInstallationSchema>;
