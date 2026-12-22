import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  SCHEMA_VERSION,
  type AgentCapabilities,
  type AgentInstallation,
} from '@contextmesh/contracts';
import { z } from 'zod';
import { ignoreMissing, readJsonlEvents, readRecords } from '../jsonl-source.js';
import type {
  AgentAdapter,
  DiscoveryScope,
  EventBatch,
  HookSession,
  SessionHeader,
  SessionRef,
} from '../types.js';
import { StepSchema, decodeArguments, filePathsOf, normalizeRecord } from './normalize.js';

/** Application data directories documented for the app, the IDE and the CLI. */
const APPLICATIONS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const HookSchema = z.looseObject({
  conversationId: z.string().min(1),
  transcriptPath: z.string().min(1),
});

export interface AntigravityAdapterOptions {
  /** Defaults to ~/.gemini. */
  readonly geminiDir?: string;
}

/**
 * Reads `brain/<conversation>/.system_generated/logs/transcript.jsonl`, the location documented
 * for hooks. Conversations that only exist as `.pb` or `.db` files are not supported.
 */
export class AntigravityAdapter implements AgentAdapter {
  readonly agentId = 'antigravity';
  readonly displayName = 'Antigravity';
  readonly capabilities: AgentCapabilities = {
    sessionDiscovery: 'supported',
    historicalImport: 'supported',
    incrementalIngestion: 'supported',
    // Hooks are documented and the payload is parsed, but no live hook has been exercised.
    lifecycleNotifications: 'unverified',
    subagentTranscripts: 'unsupported',
  };

  readonly #geminiDir: string;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.#geminiDir = resolve(options.geminiDir ?? join(homedir(), '.gemini'));
  }

  async detect(): Promise<AgentInstallation> {
    const present = await Promise.all(
      APPLICATIONS.map((name) =>
        stat(join(this.#geminiDir, name)).then(
          (s) => s.isDirectory(),
          (error: unknown) => ignoreMissing(error, false),
        ),
      ),
    );
    const detected = present.includes(true);
    return {
      schemaVersion: SCHEMA_VERSION,
      agentId: this.agentId,
      displayName: this.displayName,
      detected,
      version: null,
      dataDir: detected ? this.#geminiDir : null,
      capabilities: this.capabilities,
    };
  }

  /** The transcript does not name its workspace, so the scope cannot narrow the result. */
  async discoverSessions(_scope: DiscoveryScope): Promise<SessionRef[]> {
    const refs: SessionRef[] = [];
    for (const application of APPLICATIONS) {
      const brain = join(this.#geminiDir, application, 'brain');
      const ids = await readdir(brain).catch((error: unknown) => ignoreMissing(error, []));
      for (const nativeSessionId of ids) {
        if (!CONVERSATION_ID.test(nativeSessionId)) continue;
        const sourcePath = join(
          brain,
          nativeSessionId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        const info = await stat(sourcePath).catch((error: unknown) => ignoreMissing(error, null));
        if (info === null) continue;
        refs.push({
          agentId: this.agentId,
          nativeSessionId,
          workspaceKnown: false,
          sourcePath,
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
        });
      }
    }
    return refs.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  async readHeader(ref: SessionRef): Promise<SessionHeader | null> {
    const paths = new Set<string>();
    let empty = true;
    for await (const record of readRecords(ref.sourcePath)) {
      const step = StepSchema.safeParse(record);
      if (!step.success) continue;
      empty = false;
      for (const call of step.data.tool_calls ?? []) {
        for (const path of filePathsOf(decodeArguments(call.args))) {
          if (isAbsolute(path)) paths.add(path);
        }
      }
    }
    return empty
      ? null
      : { cwd: null, gitBranch: null, agentVersion: null, pathEvidence: [...paths] };
  }

  readEvents(ref: SessionRef, cursor: string | null): AsyncIterable<EventBatch> {
    return readJsonlEvents(ref, cursor, (json, position, line) =>
      normalizeRecord(json, position, line, ref),
    );
  }

  parseHook(input: unknown): HookSession {
    const { conversationId, transcriptPath } = HookSchema.parse(input);
    return { nativeSessionId: conversationId, transcriptPath };
  }
}
