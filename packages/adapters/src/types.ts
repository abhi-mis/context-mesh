import type {
  AgentCapabilities,
  AgentEvent,
  AgentId,
  AgentInstallation,
} from '@contextmesh/contracts';

/** A session known to exist. Obtaining one never requires reading its conversation. */
export interface SessionRef {
  readonly agentId: AgentId;
  readonly nativeSessionId: string;
  /**
   * False if the agent does not record where a session took place. Such sessions are listed for
   * every project, and the user states the project when importing.
   */
  readonly workspaceKnown: boolean;
  readonly sourcePath: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
}

/** `project` limits discovery to one working directory; `all` must be an explicit choice. */
export type DiscoveryScope =
  { readonly kind: 'project'; readonly path: string } | { readonly kind: 'all' };

export interface SessionHeader {
  /** Null if the agent does not record it. */
  readonly cwd: string | null;
  /** Absolute paths the session worked with; used to check a user-stated project. */
  readonly pathEvidence?: readonly string[];
  readonly gitBranch: string | null;
  readonly agentVersion: string | null;
}

/** Locates a skipped record. Deliberately carries no record content. */
export interface RecordIssue {
  readonly position: number;
  readonly kind: 'malformed-json' | 'invalid-record' | 'oversized-record';
}

export interface EventBatch {
  readonly events: readonly AgentEvent[];
  /** Resume position after this batch. Opaque to everything but the adapter. */
  readonly cursor: string;
  /** Latest title seen in this batch, if any. */
  readonly title: string | null;
  readonly issues: readonly RecordIssue[];
  /** Well-formed records or content blocks not mapped to events, by native type. */
  readonly ignored: Readonly<Record<string, number>>;
  /** The supplied cursor no longer matched the source, so reading restarted at the beginning. */
  readonly restarted: boolean;
}

/** A session named by a lifecycle hook. Untrusted until matched against discovery. */
export interface HookSession {
  readonly nativeSessionId: string;
  readonly transcriptPath: string;
}

export interface AgentAdapter {
  readonly agentId: AgentId;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  detect(): Promise<AgentInstallation>;
  discoverSessions(scope: DiscoveryScope): Promise<SessionRef[]>;
  /** Null if the session contains no conversation yet. */
  readHeader(ref: SessionRef): Promise<SessionHeader | null>;
  /**
   * Yields everything after `cursor` (or from the start if null). Always yields at least
   * one batch. Events are raw: redaction is the ingestion engine's responsibility.
   */
  readEvents(ref: SessionRef, cursor: string | null): AsyncIterable<EventBatch>;
  /** Parses the payload this agent sends to hooks. Throws if it is invalid. */
  parseHook(input: unknown): HookSession;
}
