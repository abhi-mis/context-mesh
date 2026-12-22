import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  SCHEMA_VERSION,
  type AgentCapabilities,
  type AgentInstallation,
} from '@contextmesh/contracts';
import { z } from 'zod';
import { readCliVersion } from '../cli-version.js';
import { parseSnakeCaseHook } from '../hook.js';
import { ignoreMissing, readJsonlEvents, readRecords } from '../jsonl-source.js';
import type {
  AgentAdapter,
  DiscoveryScope,
  EventBatch,
  HookSession,
  SessionHeader,
  SessionRef,
} from '../types.js';
import { normalizeRecord } from './normalize.js';

const ROLLOUT_FILE = /^rollout-.+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;

const SessionMetaSchema = z.looseObject({
  type: z.literal('session_meta'),
  payload: z.looseObject({
    cwd: z.string().min(1),
    cli_version: z.string().optional(),
    thread_source: z.string().nullish(),
    source: z.unknown(),
    git: z.looseObject({ branch: z.string().nullish() }).nullish(),
  }),
});

export interface CodexAdapterOptions {
  /** Defaults to CODEX_HOME, then ~/.codex. */
  readonly homeDir?: string;
  readonly readVersion?: () => Promise<string | null>;
}

export class CodexAdapter implements AgentAdapter {
  readonly agentId = 'codex';
  readonly displayName = 'Codex';
  readonly capabilities: AgentCapabilities = {
    sessionDiscovery: 'supported',
    historicalImport: 'supported',
    incrementalIngestion: 'supported',
    // Hooks are documented and the payload is parsed, but no live hook has been exercised.
    lifecycleNotifications: 'unverified',
    subagentTranscripts: 'unsupported',
  };

  readonly #homeDir: string;
  readonly #readVersion: () => Promise<string | null>;

  constructor(options: CodexAdapterOptions = {}) {
    const fromEnv = process.env['CODEX_HOME'];
    this.#homeDir = resolve(options.homeDir ?? (fromEnv ? fromEnv : join(homedir(), '.codex')));
    this.#readVersion = options.readVersion ?? (() => readCliVersion('codex'));
  }

  async detect(): Promise<AgentInstallation> {
    const [version, hasData] = await Promise.all([
      this.#readVersion(),
      stat(join(this.#homeDir, 'sessions')).then(
        (s) => s.isDirectory(),
        (error: unknown) => ignoreMissing(error, false),
      ),
    ]);
    return {
      schemaVersion: SCHEMA_VERSION,
      agentId: this.agentId,
      displayName: this.displayName,
      detected: version !== null || hasData,
      version,
      dataDir: hasData ? this.#homeDir : null,
      capabilities: this.capabilities,
    };
  }

  /**
   * Reads only the first record of each rollout. It holds session metadata, including the
   * working directory, and no conversation. Subagent threads are excluded.
   */
  async discoverSessions(scope: DiscoveryScope): Promise<SessionRef[]> {
    const refs: SessionRef[] = [];
    for (const folder of ['sessions', 'archived_sessions']) {
      const root = join(this.#homeDir, folder);
      const names = await readdir(root, { recursive: true }).catch((error: unknown) =>
        ignoreMissing(error, []),
      );
      for (const name of names) {
        const nativeSessionId = ROLLOUT_FILE.exec(name.split(/[/\\]/).at(-1) ?? '')?.[1];
        if (nativeSessionId === undefined) continue;
        const sourcePath = join(root, name);
        const meta = await readMeta(sourcePath);
        if (meta === null || isSubagent(meta)) continue;
        if (scope.kind === 'project' && !isSameOrInside(meta.payload.cwd, scope.path)) continue;
        const info = await stat(sourcePath);
        refs.push({
          agentId: this.agentId,
          nativeSessionId,
          workspaceKnown: true,
          sourcePath,
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
        });
      }
    }
    return refs.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  async readHeader(ref: SessionRef): Promise<SessionHeader | null> {
    const meta = await readMeta(ref.sourcePath);
    return (
      meta && {
        cwd: meta.payload.cwd,
        gitBranch: meta.payload.git?.branch ?? null,
        agentVersion: meta.payload.cli_version ?? null,
      }
    );
  }

  async *readEvents(ref: SessionRef, cursor: string | null): AsyncGenerator<EventBatch> {
    const version = (await this.readHeader(ref))?.agentVersion ?? null;
    yield* readJsonlEvents(ref, cursor, (json, position) =>
      normalizeRecord(json, position, ref, version),
    );
  }

  parseHook(input: unknown): HookSession {
    return parseSnakeCaseHook(input);
  }
}

type SessionMeta = z.infer<typeof SessionMetaSchema>;

async function readMeta(path: string): Promise<SessionMeta | null> {
  for await (const record of readRecords(path, 1)) {
    const parsed = SessionMetaSchema.safeParse(record);
    return parsed.success ? parsed.data : null;
  }
  return null;
}

/** Subagent rollouts also embed a copy of their parent's history. */
function isSubagent(meta: SessionMeta): boolean {
  const { thread_source, source } = meta.payload;
  return (
    thread_source === 'subagent' ||
    (typeof source === 'object' && source !== null && 'subagent' in source)
  );
}

function isSameOrInside(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!/^\.\.(?:[/\\]|$)/.test(path) && resolve(parent, path) !== path);
}
