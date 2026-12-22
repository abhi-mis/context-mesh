#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  sessionFromHook,
  type AgentAdapter,
  type SessionRef,
} from '@contextmesh/adapters';
import { sessionIdFor, type Project } from '@contextmesh/contracts';
import {
  IngestionEngine,
  ProjectResolver,
  canonicalPath,
  createProject,
  defaultDataDir,
  pathKey,
  type IngestionReport,
} from '@contextmesh/core';
import { Redactor } from '@contextmesh/security';
import { ContextStore } from '@contextmesh/storage';

const USAGE = `ContextMesh development CLI. All data stays on this machine.

  agents                          Detect supported agents
  discover [--path DIR | --all]   List a directory's sessions (metadata only)
  import SESSION_ID [--path DIR]  Import one session recorded in DIR
  sync [--watch]                  Ingest new events of already imported sessions
  hook AGENT                      Sync the session named by an agent's hook (stdin)
  projects                        List stored projects
  sessions                        List imported sessions
  show SESSION_ID                 Print an imported conversation
  search QUERY...                 Search one project
      [--type TYPE] [--file TEXT] [--since DATE] [--limit N]
  map DIR NAME                    Assign DIR and everything below it to project NAME
  memories [--path DIR]           List saved memories and handoffs of a project
  delete-memory MEMORY_ID         Delete a saved memory or handoff
  stats                           Ingestion statistics
  delete-session SESSION_ID       Delete an imported session from ContextMesh
  delete-project PROJECT_ID       Delete a project and all its sessions from ContextMesh
  prune --older-than-days N       Delete sessions inactive for N days
      [--dry-run]                 (default N: CONTEXTMESH_RETENTION_DAYS)

Options:
  --path DIR             Directory to work on (default: current directory)
  --agent AGENT          claude-code, codex or antigravity (discover, import)
  --project-id ID        Select a stored project directly (search, sessions, memories)
  --include-tool-output  Also store redacted tool output (import, sync, hook)
  --json                 Machine-readable output

The database is stored in ${defaultDataDir()} (override: CONTEXTMESH_HOME).`;

class UsageError extends Error {}

const { values: flags, positionals } = parse();
const [command, ...args] = positionals;

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        path: { type: 'string' },
        agent: { type: 'string' },
        'project-id': { type: 'string' },
        all: { type: 'boolean', default: false },
        watch: { type: 'boolean', default: false },
        type: { type: 'string', multiple: true },
        file: { type: 'string' },
        since: { type: 'string' },
        limit: { type: 'string' },
        'older-than-days': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        'include-tool-output': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const adapters: readonly AgentAdapter[] = [
  new ClaudeCodeAdapter(),
  new CodexAdapter(),
  new AntigravityAdapter(),
];

async function main(): Promise<void> {
  if (flags.help || command === undefined) {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case 'agents': {
      const agents = await Promise.all(adapters.map((adapter) => adapter.detect()));
      print(agents, (a) =>
        [
          `${a.displayName}: ${a.detected ? 'detected' : 'not detected'}`,
          `  version: ${a.version ?? 'unknown'}`,
          `  data:    ${a.dataDir ?? 'none'}`,
          ...Object.entries(a.capabilities).map(([name, status]) => `  ${name}: ${status}`),
        ].join('\n'),
      );
      return;
    }
    case 'discover': {
      const refs = await discover();
      print(
        refs,
        (r) =>
          `${r.nativeSessionId}  ${r.modifiedAt}  ${r.agentId}  ${r.sizeBytes} bytes` +
          (r.workspaceKnown ? '' : '  (project not recorded)'),
      );
      return;
    }
    case 'import': {
      const id = required(args[0], 'SESSION_ID');
      const match = (await discover()).find((ref) => ref.nativeSessionId === id);
      if (!match) {
        throw new UsageError(`No session ${id} in ${targetPath()}. Run "discover", or use --path.`);
      }
      await withStore(async (store) => {
        const report = await engine(store).ingest(adapterFor(match.agentId), match, {
          authorizedPath: targetPath(),
        });
        printReports([report]);
      });
      return;
    }
    case 'sync':
      await withStore(sync);
      return;
    case 'hook': {
      const adapter = adapterFor(required(args[0], 'AGENT'));
      const ref = await sessionFromHook(adapter, JSON.parse(await readStdin()));
      if (ref === null) return;
      await withStore(async (store) => {
        // A hook only continues sessions the user already imported; it never widens consent.
        if (store.getSession(sessionIdFor(ref.agentId, ref.nativeSessionId)) === null) return;
        await engine(store).ingest(adapter, ref);
      });
      return;
    }
    case 'projects':
      await withStore((store) => {
        const projects = store.listProjects().map((project) => ({
          ...project,
          repositories: store.listRepositories(project.id).map((r) => r.rootPath),
          sessions: store.listSessions(project.id).length,
        }));
        print(
          projects,
          (p) =>
            `${p.id}  ${p.name}  [${p.identityKind}: ${p.identityKey}]  ${p.sessions} sessions`,
        );
      });
      return;
    case 'sessions':
      await withStore((store) => {
        print(
          store.listSessions(flags['project-id']),
          (s) =>
            `${s.nativeSessionId}  ${s.updatedAt ?? '-'}  ${s.agentId}  ${s.title ?? '(untitled)'}`,
        );
      });
      return;
    case 'show':
      await withStore((store) => {
        const id = importedSessionId(store, required(args[0], 'SESSION_ID'));
        print(store.getConversation(id), (m) => `--- ${m.role} ${m.timestamp}\n${m.text}`);
      });
      return;
    case 'search':
      await withStore(async (store) => {
        const query = required(args.join(' ').trim() || undefined, 'QUERY');
        const project = await selectProject(store);
        const hits = store.search(project.id, query, {
          ...(flags.type && { types: flags.type.map(eventType) }),
          ...(flags.file !== undefined && { file: flags.file }),
          ...(flags.since !== undefined && { since: isoDate(flags.since) }),
          ...(flags.limit !== undefined && { limit: positiveInteger(flags.limit, '--limit') }),
        });
        print(
          hits,
          (h) =>
            `${h.event.timestamp}  ${h.event.type}  ${h.sessionTitle ?? h.event.provenance.nativeSessionId}\n    ${h.snippet.replace(/\s+/g, ' ')}`,
        );
      });
      return;
    case 'map':
      await withStore((store) => {
        const directory = canonicalPath(required(args[0], 'DIR'));
        const name = required(args[1], 'NAME');
        const project = createProject('mapping', name.toLowerCase(), name);
        store.setProjectMapping(pathKey(directory), project);
        print([project], (p) => `${directory} -> ${p.name}. Run "sync" to move imported sessions.`);
      });
      return;
    case 'memories':
      await withStore(async (store) => {
        print(
          store.listMemories((await selectProject(store)).id),
          (m) => `${m.id}  ${m.createdAt}  ${m.kind}  ${m.title}  (by ${m.createdBy})`,
        );
      });
      return;
    case 'delete-memory':
      await withStore((store) => {
        if (!store.deleteMemory(required(args[0], 'MEMORY_ID'))) {
          throw new UsageError('No such memory');
        }
        console.log('Deleted.');
      });
      return;
    case 'stats':
      await withStore((store) => {
        print([store.stats()], (s) => JSON.stringify(s, null, 2));
      });
      return;
    case 'delete-session':
      await withStore((store) => {
        store.deleteSession(importedSessionId(store, required(args[0], 'SESSION_ID')));
        console.log('Deleted. The original agent transcript was not touched.');
      });
      return;
    case 'delete-project':
      await withStore((store) => {
        if (!store.deleteProject(required(args[0], 'PROJECT_ID'))) {
          throw new UsageError('No such project');
        }
        console.log('Deleted. The original agent transcripts were not touched.');
      });
      return;
    case 'prune':
      await withStore((store) => {
        const setting = flags['older-than-days'] ?? process.env['CONTEXTMESH_RETENTION_DAYS'];
        const days = positiveInteger(required(setting, '--older-than-days'), '--older-than-days');
        const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
        const expired = store.listSessionsInactiveSince(cutoff);
        if (!flags['dry-run']) for (const session of expired) store.deleteSession(session.id);
        print(
          expired,
          (s) => `${flags['dry-run'] ? 'would delete' : 'deleted'} ${s.nativeSessionId}`,
        );
      });
      return;
    default:
      throw new UsageError(`Unknown command "${command}". Run with --help.`);
  }
}

async function sync(store: ContextStore): Promise<void> {
  const ingestion = engine(store);
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once('SIGINT', stop);
  for (;;) {
    const { reports, failures } = await ingestion.syncImported(adapters);
    for (const { nativeSessionId, error } of failures) {
      console.error(`Could not sync ${nativeSessionId}: ${explain(error)}`);
      process.exitCode = 1;
    }
    const changed = reports.filter((r) => r.inserted > 0 || r.issues.length > 0);
    if (!flags.watch) {
      printReports(reports);
      return;
    }
    if (changed.length > 0) printReports(changed);
    await sleep(2000, controller.signal);
    if (controller.signal.aborted) return;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}

async function discover(): Promise<SessionRef[]> {
  if (flags.all && command !== 'discover') throw new UsageError('--all only applies to discover');
  const scope = flags.all
    ? ({ kind: 'all' } as const)
    : ({ kind: 'project', path: targetPath() } as const);
  const selected = flags.agent === undefined ? adapters : [adapterFor(flags.agent)];
  return (await Promise.all(selected.map((a) => a.discoverSessions(scope)))).flat();
}

function engine(store: ContextStore): IngestionEngine {
  return new IngestionEngine(store, new ProjectResolver(store), new Redactor(), {
    storeToolOutput: flags['include-tool-output'],
  });
}

async function withStore(work: (store: ContextStore) => void | Promise<void>): Promise<void> {
  const store = new ContextStore(join(defaultDataDir(), 'contextmesh.db'));
  try {
    await work(store);
  } finally {
    store.close();
  }
}

async function selectProject(store: ContextStore): Promise<Project> {
  const id = flags['project-id'];
  const project = store.getProject(
    id ?? (await new ProjectResolver(store).resolve(targetPath())).project.id,
  );
  if (!project) {
    throw new UsageError(
      `No stored project for ${id ?? targetPath()}. Run "projects" to list them.`,
    );
  }
  return project;
}

function adapterFor(agentId: string): AgentAdapter {
  const adapter = adapters.find((a) => a.agentId === agentId);
  if (!adapter) {
    throw new UsageError(`Unknown agent. Use ${adapters.map((a) => a.agentId).join(', ')}.`);
  }
  return adapter;
}

function importedSessionId(store: ContextStore, nativeId: string): string {
  const session = store.listSessions().find((s) => s.nativeSessionId === nativeId);
  if (!session) throw new UsageError(`Session ${nativeId} has not been imported`);
  return session.id;
}

function targetPath(): string {
  return canonicalPath(flags.path ?? '.');
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new UsageError(`Missing ${name}`);
  return value;
}

function positiveInteger(value: string, name: string): number {
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new UsageError(`${name} must be a positive integer`);
  return Number(value);
}

function isoDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new UsageError('--since must be a date');
  return date.toISOString();
}

function eventType(value: string) {
  const types = ['message.user', 'message.assistant', 'tool.call', 'tool.result'] as const;
  const type = types.find((t) => t === value);
  if (!type) throw new UsageError(`--type must be one of ${types.join(', ')}`);
  return type;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function print<T>(items: readonly T[], format: (item: T) => string): void {
  if (flags.json) console.log(JSON.stringify(items, null, 2));
  else console.log(items.length === 0 ? '(none)' : items.map(format).join('\n'));
}

/** Reports carry counts and positions, never conversation content. */
function printReports(reports: readonly IngestionReport[]): void {
  print(
    reports.map((r) => ({
      nativeSessionId: r.session.nativeSessionId,
      project: r.project.name,
      projectId: r.project.id,
      inserted: r.inserted,
      duplicates: r.duplicates,
      issues: r.issues,
      ignored: r.ignored,
      redactions: r.redactions,
      restarted: r.restarted,
    })),
    (r) =>
      `${r.nativeSessionId} -> ${r.project}: ${r.inserted} new, ${r.duplicates} duplicate, ` +
      `${r.issues.length} skipped as invalid, redactions ${JSON.stringify(r.redactions)}` +
      (r.restarted ? ' (source was rewritten; read from start)' : ''),
  );
}

main().catch((error: unknown) => {
  console.error(explain(error));
  // Exit code 1 is non-blocking for agent hooks; 2 would block the agent.
  process.exitCode = 1;
});

/** Zod and JSON errors can quote their input, so only known-safe messages are shown verbatim. */
function explain(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown error';
  const safe = error instanceof UsageError || error.name === 'IngestionError';
  return safe || process.env['CONTEXTMESH_DEBUG'] ? error.message : describe(error);
}

function describe(error: Error): string {
  if (error instanceof SyntaxError) return 'Invalid JSON input';
  if (error.name === 'ZodError' || error.name === '$ZodError') return 'Input failed validation';
  return `${error.name}: ${error.message}`;
}
