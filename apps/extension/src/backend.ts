import type { AgentAdapter, SessionRef } from '@contextmesh/adapters';
import { sessionIdFor, type Project } from '@contextmesh/contracts';
import {
  IngestionEngine,
  ProjectResolver,
  isWithin,
  pathKey,
  type ProjectResolution,
} from '@contextmesh/core';
import { ProjectMemory, type AuthoredMemory } from '@contextmesh/memory';
import { TeamError } from '@contextmesh/collaboration';
import { Redactor } from '@contextmesh/security';
import type { ContextStore } from '@contextmesh/storage';
import type {
  AgentStatus,
  ImportOutcome,
  MemoryView,
  Method,
  Options,
  Overview,
  Request,
  Results,
  TimelineEntry,
} from '@contextmesh/webview/protocol';
import {
  ConnectionError,
  configFileFor,
  connect,
  connectionState,
  disconnect,
  type ServerCommand,
} from './connections.js';
import { UserError } from './errors.js';
import { Team, type TeamHost } from './team.js';

/** What the backend needs from the IDE. Keeps it testable without one. */
export interface Host {
  /** Folder currently shown, or null if none is open. */
  folder(): string | null;
  folderCount(): number;
  options(): Options;
  configure(options: { readonly [K in keyof Options]?: Options[K] | undefined }): Promise<void>;
  selectFolder(): Promise<void>;
  openConversation(sessionId: string, title: string): void;
  /** Asks the user. Resolves to true only if they chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  serverCommand(folder: string): ServerCommand;
  /** Tells open views to reload. */
  changed(): void;
  readonly team: TeamHost;
}

const DAY_MS = 86_400_000;
const PROJECT_CACHE_MS = 10_000;

export class Backend {
  readonly #redactor = new Redactor();
  readonly #resolver: ProjectResolver;
  #cache: { folder: string; at: number; resolution: Promise<ProjectResolution> } | null = null;
  #syncing: Promise<void> | null = null;
  readonly team: Team;

  constructor(
    private readonly store: ContextStore,
    private readonly databasePath: string,
    private readonly adapters: readonly AgentAdapter[],
    private readonly host: Host,
  ) {
    this.#resolver = new ProjectResolver(store);
    this.team = new Team(store, this.#redactor, host, async () => {
      const folder = this.#folder();
      const { project, repository } = await this.#resolve(folder);
      return { folder, project, remoteKey: repository?.remoteKey ?? null };
    });
  }

  async handle<R extends Request>(request: R): Promise<Results[R['method']]> {
    return (await this.#dispatch(request)) as Results[R['method']];
  }

  async #dispatch(request: Request): Promise<Results[Method]> {
    switch (request.method) {
      case 'overview':
        return this.#overview();
      case 'timeline':
        return this.#timeline();
      case 'conversation': {
        const memory = await this.#memory();
        const page = memory.history(request.sessionId, request.offset, 50);
        const session = this.store.getSession(request.sessionId);
        return (
          page && {
            ...page,
            shared: session?.ownership.visibility === 'workspace',
            canShare: session !== null && this.#canShare(memory.project),
            canRemove: memory.team?.canRemove(request.sessionId) ?? false,
          }
        );
      }
      case 'openConversation':
        this.host.openConversation(request.sessionId, request.title);
        return null;
      case 'search': {
        const memory = await this.#memory();
        const { memories, conversations } = memory.search(request.query, 20);
        return { memories: this.#withSharing(memory, memories), conversations };
      }
      case 'memories': {
        const memory = await this.#memory();
        return this.#withSharing(memory, memory.memories());
      }
      case 'saveMemory': {
        const { kind, title, body } = request;
        (await this.#memory()).save({ kind, title, body, createdBy: 'you' });
        return this.#done();
      }
      case 'deleteMemory': {
        const memory = this.store.getMemory((await this.#project()).id, request.id);
        if (!memory) throw new UserError('This memory no longer exists.');
        if (
          await this.host.confirm(
            `Delete "${memory.title}"?`,
            `This cannot be undone.${withdrawalNote(memory)}`,
            'Delete',
          )
        ) {
          this.store.deleteMemory(memory.id);
        }
        return this.#deleted();
      }
      case 'available':
        return (await this.#available()).map(
          ({ agentId, nativeSessionId, modifiedAt, sizeBytes, workspaceKnown }) => ({
            agentId,
            nativeSessionId,
            modifiedAt,
            sizeBytes,
            workspaceKnown,
          }),
        );
      case 'locate':
        return this.#locate();
      case 'import':
        return this.#import(request.sessions);
      case 'deleteSession': {
        const session = this.store.getSession(request.sessionId);
        if (session?.projectId !== (await this.#project()).id) {
          throw new UserError('This conversation is no longer in the project.');
        }
        const confirmed = await this.host.confirm(
          'Remove this conversation from ContextMesh?',
          "The assistant's own copy is not touched, so you can import it again while it exists." +
            withdrawalNote(session),
          'Remove',
        );
        if (confirmed) this.store.deleteSession(session.id);
        return this.#deleted();
      }
      case 'sync':
        await this.sync();
        return null;
      case 'connect':
        return this.#connect(request.agentId);
      case 'disconnect': {
        const file = configFileFor(request.agentId);
        const confirmed = await this.host.confirm(
          `Remove ContextMesh from ${file}?`,
          'Other entries in the file stay as they are.',
          'Remove',
        );
        if (confirmed) await disconnect(this.#folder(), request.agentId);
        return this.#done();
      }
      case 'rename': {
        const project = await this.#project();
        this.store.upsertProject(project);
        this.store.renameProject(project.id, request.name);
        return this.#done();
      }
      case 'merge': {
        const project = await this.#project();
        // Only what we offered ourselves may be merged, not any project the view names.
        const source = this.#mergeable(project).find((p) => p.id === request.projectId);
        if (!source) throw new UserError('There is nothing to combine any more.');
        const confirmed = await this.host.confirm(
          `Combine "${source.name}" with "${project.name}"?`,
          'All conversations and memories are kept, in one project. Those moved become private if ' +
            'they were shared with a team. This cannot be undone.',
          'Combine',
        );
        if (confirmed) this.store.mergeProjects(source.id, project);
        return this.#deleted();
      }
      case 'deleteProject': {
        const project = await this.#project();
        const confirmed = await this.host.confirm(
          `Delete everything ContextMesh stores about "${project.name}"?`,
          'All imported conversations, memories and handoffs of this project are deleted. ' +
            "The assistants' own copies are not touched. What you shared with a team is withdrawn. This cannot be undone.",
          'Delete everything',
        );
        if (confirmed) this.store.deleteProject(project.id);
        return this.#deleted();
      }
      case 'selectFolder':
        await this.host.selectFolder();
        return this.#done();
      case 'configure':
        if (await this.#confirmOptions(request.options)) await this.host.configure(request.options);
        return this.#done();
      case 'team':
        return this.team.status();
      default: {
        const result = await this.team.handle(request);
        this.#done();
        return result;
      }
    }
  }

  /** Ingests what was added to imported conversations. Concurrent calls share one run. */
  sync(): Promise<void> {
    this.#syncing ??= this.#runSync().finally(() => {
      this.#syncing = null;
    });
    return this.#syncing;
  }

  /** Resolves when no sync is running. Does not start one. */
  idle(): Promise<void> {
    return (this.#syncing ?? Promise.resolve()).catch(() => undefined);
  }

  /** Applies the retention setting. Returns the number of sessions deleted. */
  prune(): number {
    const { retentionDays } = this.host.options();
    if (retentionDays <= 0) return 0;
    const cutoff = new Date(Date.now() - retentionDays * DAY_MS).toISOString();
    const expired = this.store.listSessionsInactiveSince(cutoff);
    for (const session of expired) this.store.deleteSession(session.id);
    if (expired.length > 0) this.#done();
    return expired.length;
  }

  async #runSync(): Promise<void> {
    const project = await this.#project();
    const { reports, failures } = await this.#engine().syncImported(this.adapters, project.id);
    if (reports.some((report) => report.inserted > 0)) this.#done();
    if (failures.length > 0) {
      throw new UserError(`${failures.length} conversations could not be updated.`);
    }
  }

  #engine(): IngestionEngine {
    return new IngestionEngine(this.store, this.#resolver, this.#redactor, {
      storeToolOutput: this.host.options().storeToolOutput,
    });
  }

  #folder(): string {
    const folder = this.host.folder();
    if (folder === null) throw new UserError('Open a folder first.');
    return folder;
  }

  async #project(): Promise<Project> {
    return (await this.#resolve(this.#folder())).project;
  }

  /** Asks Git at most every few seconds, although views load several things at once. */
  #resolve(folder: string): Promise<ProjectResolution> {
    const fresh = this.#cache?.folder === folder && Date.now() - this.#cache.at < PROJECT_CACHE_MS;
    if (!this.#cache || !fresh) {
      this.#cache = { folder, at: Date.now(), resolution: this.#resolver.resolve(folder) };
    }
    return this.#cache.resolution;
  }

  #canShare(project: Project): boolean {
    const role = this.store.team.getLink(project.id)?.role;
    return role === 'owner' || role === 'member';
  }

  #withSharing(
    { project, team }: ProjectMemory,
    memories: readonly AuthoredMemory[],
  ): MemoryView[] {
    const scopes = this.store.team.memoryScopes(project.id);
    return memories.map((memory) => ({
      ...memory,
      shared: scopes.get(memory.id) ?? null,
      canRemove: team?.canRemove(memory.id) ?? false,
    }));
  }

  async #memory(): Promise<ProjectMemory> {
    return new ProjectMemory(this.store, this.#redactor, await this.#project());
  }

  #done(): null {
    this.#cache = null;
    this.host.changed();
    return null;
  }

  /** Reports it if the server still has a copy that cannot be removed at the moment. */
  async #deleted(): Promise<null> {
    this.#done();
    await this.team.checkWithdrawn();
    return null;
  }

  /** The view shows untrusted text, so it must not be able to delete or record more by itself. */
  async #confirmOptions(change: Extract<Request, { method: 'configure' }>['options']) {
    const now = this.host.options();
    const days = change.retentionDays ?? 0;
    if (days > 0 && (now.retentionDays === 0 || days < now.retentionDays)) {
      const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
      const expired = this.store.listSessionsInactiveSince(cutoff).length;
      const confirmed = await this.host.confirm(
        `Delete conversations after ${days === 1 ? '1 day' : `${days} days`} without activity?`,
        `This applies to all projects. ${expired === 1 ? '1 conversation is' : `${expired} conversations are`} ` +
          "older than that and will be deleted. The assistants' own copies are not touched.",
        'Delete old conversations',
      );
      if (!confirmed) return false;
    }
    if (change.storeToolOutput === true && !now.storeToolOutput) {
      return this.host.confirm(
        'Store the output of tools?',
        'It often contains whole files and the output of commands. Assistants connected to a project ' +
          'can then read it too. It is never shared with a team.',
        'Store output',
      );
    }
    return true;
  }

  async #overview(): Promise<Overview | null> {
    const folder = this.host.folder();
    if (folder === null) return null;
    const server = this.host.serverCommand(folder);
    const [project, agents] = await Promise.all([
      this.#project(),
      Promise.all(
        this.adapters.map(async (adapter): Promise<AgentStatus> => {
          const [installation, connection] = await Promise.all([
            adapter.detect(),
            connectionState(folder, adapter.agentId, server),
          ]);
          return {
            agentId: adapter.agentId,
            name: adapter.displayName,
            detected: installation.detected,
            version: installation.version,
            connection,
            configFile: configFileFor(adapter.agentId),
          };
        }),
      ),
    ]);
    return {
      folder,
      folders: this.host.folderCount(),
      project: { id: project.id, name: project.name },
      agents,
      sessions: this.store.listSessions(project.id).length,
      memories: this.store.listMemories(project.id).length,
      mergeable: this.#mergeable(project),
      options: this.host.options(),
      databasePath: this.databasePath,
      canShare: this.#canShare(project),
    };
  }

  /** Projects identified by a path in this folder, before it had its present identity. */
  #mergeable(current: Project): Overview['mergeable'] {
    const folder = pathKey(this.#folder());
    return this.store
      .listProjects()
      .filter(
        (project) =>
          project.id !== current.id &&
          (project.identityKind === 'local-path' || project.identityKind === 'git-root') &&
          isWithin(project.identityKey, folder),
      )
      .map(({ id, name }) => ({
        id,
        name,
        sessions: this.store.listSessions(id).length,
        memories: this.store.listMemories(id).length,
      }));
  }

  async #timeline(): Promise<TimelineEntry[]> {
    const memory = await this.#memory();
    const shared = new Set(
      this.store
        .listSessions(memory.project.id)
        .filter((session) => session.ownership.visibility === 'workspace')
        .map((session) => session.id),
    );
    const sessions = memory.recentSessions(200).map((session) => ({
      kind: 'session' as const,
      at: session.updatedAt ?? '',
      session: { ...session, shared: shared.has(session.sessionId) },
    }));
    const handoffs = this.#withSharing(
      memory,
      memory.memories({ kinds: ['handoff'], limit: 100 }),
    ).map((handoff) => ({ kind: 'handoff' as const, at: handoff.createdAt, handoff }));
    return [...sessions, ...handoffs].sort((a, b) => b.at.localeCompare(a.at));
  }

  /** Sessions that could be imported into this project. Reads metadata only. */
  async #available(): Promise<SessionRef[]> {
    const path = this.#folder();
    const found = await Promise.all(
      this.adapters.map((adapter) => adapter.discoverSessions({ kind: 'project', path })),
    );
    return found
      .flat()
      .filter((ref) => !this.store.getSession(sessionIdFor(ref.agentId, ref.nativeSessionId)));
  }

  async #locate(): Promise<string[]> {
    const folder = pathKey(this.#folder());
    const located: string[] = [];
    for (const ref of await this.#available()) {
      if (ref.workspaceKnown) continue;
      const header = await this.#adapter(ref.agentId).readHeader(ref);
      if (header?.pathEvidence?.some((path) => isWithin(pathKey(path), folder))) {
        located.push(ref.nativeSessionId);
      }
    }
    return located;
  }

  async #import(
    sessions: readonly { readonly agentId: string; readonly nativeSessionId: string }[],
  ): Promise<ImportOutcome | null> {
    const folder = this.#folder();
    const available = await this.#available();
    const refs = sessions.map(({ agentId, nativeSessionId }) => {
      const ref = available.find(
        (r) => r.agentId === agentId && r.nativeSessionId === nativeSessionId,
      );
      if (!ref) throw new UserError('A selected conversation is no longer available.');
      return ref;
    });
    const count = refs.length === 1 ? 'this conversation' : `${refs.length} conversations`;
    const unknown = refs.filter((ref) => !ref.workspaceKnown).length;
    const confirmed = await this.host.confirm(
      `Import ${count}?`,
      'They are copied into a database on this computer, and new messages are added as they appear. ' +
        'Every assistant you connect to this project can then read them, which sends what it reads ' +
        "to that assistant's provider. Common credentials are removed first, but not reliably all." +
        (unknown > 0
          ? `\n\n${unknown} of them do not record a project. You confirm that they belong to ${folder}.`
          : ''),
      'Import',
    );
    if (!confirmed) return null;

    const engine = this.#engine();
    let imported = 0;
    let messages = 0;
    let redactions = 0;
    const errors: string[] = [];
    for (const ref of refs) {
      try {
        const report = await engine.ingest(this.#adapter(ref.agentId), ref, {
          authorizedPath: folder,
        });
        imported += 1;
        messages += report.inserted;
        redactions += Object.values(report.redactions).reduce((sum, n) => sum + n, 0);
      } catch (error) {
        errors.push(describeError(error));
      }
    }
    this.#done();
    return { imported, messages, redactions, errors };
  }

  async #connect(agentId: string): Promise<null> {
    const folder = this.#folder();
    const { displayName } = this.#adapter(agentId);
    const file = configFileFor(agentId);
    const confirmed = await this.host.confirm(
      `Add ContextMesh to ${file}?`,
      `${displayName} can then read this project's imported conversations and memories, which sends ` +
        'what it reads to its provider, and save new memories. Other entries in the file stay as they ' +
        'are.\n\nThe entry contains paths of this computer, so do not commit it. Restart ' +
        `${displayName} afterwards; it may ask you to approve the server.`,
      'Add',
    );
    if (confirmed) await connect(folder, agentId, this.host.serverCommand(folder));
    return this.#done();
  }

  #adapter(agentId: string): AgentAdapter {
    const adapter = this.adapters.find((a) => a.agentId === agentId);
    if (!adapter) throw new UserError('Unknown assistant.');
    return adapter;
  }
}

function withdrawalNote({ ownership }: { ownership: { visibility: string } }): string {
  return ownership.visibility === 'workspace' ? ' It is also withdrawn from your team.' : '';
}

/** Unexpected errors can quote conversation text, so only their type is shown. */
export function describeError(error: unknown): string {
  if (
    error instanceof UserError ||
    error instanceof ConnectionError ||
    error instanceof TeamError ||
    (error instanceof Error && error.name === 'IngestionError')
  ) {
    return error.message;
  }
  return `Something went wrong (${error instanceof Error ? error.name : 'unknown error'}).`;
}
