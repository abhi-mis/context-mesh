import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  SCHEMA_VERSION,
  type AgentCapabilities,
  type AgentInstallation,
} from '@contextmesh/contracts';
import { readCliVersion } from '../cli-version.js';
import { ignoreMissing, readJsonlEvents, readRecords } from '../jsonl-source.js';
import { parseSnakeCaseHook } from '../hook.js';
import type {
  AgentAdapter,
  DiscoveryScope,
  EventBatch,
  HookSession,
  SessionHeader,
  SessionRef,
} from '../types.js';
import { normalizeRecord } from './normalize.js';
import { HeaderSchema } from './records.js';

const SESSION_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const MAX_ENCODED_LENGTH = 200;
const HEADER_LINE_LIMIT = 500;

export interface ClaudeAdapterOptions {
  /** Defaults to CLAUDE_CONFIG_DIR, then ~/.claude. */
  readonly configDir?: string;
  /** Overridable for tests. Returns null if the CLI is unavailable. */
  readonly readVersion?: () => Promise<string | null>;
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly agentId = 'claude-code';
  readonly displayName = 'Claude Code';
  readonly capabilities: AgentCapabilities = {
    sessionDiscovery: 'supported',
    historicalImport: 'supported',
    incrementalIngestion: 'supported',
    lifecycleNotifications: 'supported',
    subagentTranscripts: 'unsupported',
  };

  readonly #configDir: string;
  readonly #readVersion: () => Promise<string | null>;

  constructor(options: ClaudeAdapterOptions = {}) {
    // An empty CLAUDE_CONFIG_DIR is treated as unset.
    const fromEnv = process.env['CLAUDE_CONFIG_DIR'];
    this.#configDir = resolve(
      options.configDir ?? (fromEnv ? fromEnv : join(homedir(), '.claude')),
    );
    this.#readVersion = options.readVersion ?? (() => readCliVersion('claude'));
  }

  get projectsDir(): string {
    return join(this.#configDir, 'projects');
  }

  async detect(): Promise<AgentInstallation> {
    const [version, hasData] = await Promise.all([
      this.#readVersion(),
      stat(this.projectsDir).then(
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
      dataDir: hasData ? this.#configDir : null,
      capabilities: this.capabilities,
    };
  }

  /** Lists files and their metadata only; no transcript is opened. */
  async discoverSessions(scope: DiscoveryScope): Promise<SessionRef[]> {
    const directories = await readdir(this.projectsDir, { withFileTypes: true }).catch(
      (error: unknown) => ignoreMissing(error, []),
    );
    const refs: SessionRef[] = [];
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      if (scope.kind === 'project' && !matchesProjectDir(directory.name, scope.path)) continue;
      const parent = join(this.projectsDir, directory.name);
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        const nativeSessionId = SESSION_FILE.exec(entry.name)?.[1];
        if (!entry.isFile() || nativeSessionId === undefined) continue;
        const sourcePath = join(parent, entry.name);
        const info = await stat(sourcePath).catch((error: unknown) => ignoreMissing(error, null));
        if (info === null) continue; // Deleted by Claude Code's own cleanup meanwhile.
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
    for await (const record of readRecords(ref.sourcePath, HEADER_LINE_LIMIT)) {
      const parsed = HeaderSchema.safeParse(record);
      if (parsed.success) {
        return {
          cwd: parsed.data.cwd,
          gitBranch: parsed.data.gitBranch ?? null,
          agentVersion: parsed.data.version ?? null,
        };
      }
    }
    return null;
  }

  readEvents(ref: SessionRef, cursor: string | null): AsyncIterable<EventBatch> {
    return readJsonlEvents(ref, cursor, (json, position) => normalizeRecord(json, position, ref));
  }

  parseHook(input: unknown): HookSession {
    return parseSnakeCaseHook(input);
  }
}

/**
 * Claude Code names project directories by replacing every non-alphanumeric character of the
 * working directory with "-", truncating long names and appending a hash. The encoding is
 * lossy, so a match must be confirmed against the `cwd` recorded in the transcript.
 */
export function matchesProjectDir(
  directoryName: string,
  projectPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const encoded = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  // Windows drive letters appear in either case.
  const fold = (s: string): string => (platform === 'win32' ? s.toLowerCase() : s);
  return encoded.length <= MAX_ENCODED_LENGTH
    ? fold(directoryName) === fold(encoded)
    : fold(directoryName).startsWith(fold(encoded.slice(0, MAX_ENCODED_LENGTH)));
}
