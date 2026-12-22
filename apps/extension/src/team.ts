import {
  checkServer,
  parseProjectAddress,
  projectRef,
  TeamApi,
  TeamError,
  TeamSync,
  createToken,
  formatInvitation,
  isPublicKey,
  parseInvitation,
  type SecretStore,
  type ServerCheck,
  type TeamServer,
  type TeamUser,
  type Workspace,
} from '@contextmesh/collaboration';
import type { Project } from '@contextmesh/contracts';
import { TeamView, parseTeamId } from '@contextmesh/memory';
import type { Redactor } from '@contextmesh/security';
import type { Account, ContextStore, TeamLink } from '@contextmesh/storage';
import type { Request, TeamStatus, TeamWorkspace } from '@contextmesh/webview/protocol';
import { UserError } from './errors.js';

/** What team features need from the IDE. */
export interface TeamHost {
  /** Null if no team server is set. */
  server(): TeamServer | null;
  /** Null forgets it. */
  setServer(server: TeamServer | null): Promise<void>;
  /** What has to be run once in the database of a new team server. */
  databaseScript(): Promise<string>;
  readonly secrets: SecretStore;
  /** Address of this IDE that the browser returns to after signing in. */
  readonly returnAddress: string;
  /** URI scheme of this IDE, for invitation links. */
  readonly scheme: string;
  openBrowser(url: string): Promise<void>;
  copy(text: string): Promise<void>;
  /** Replaced in tests. */
  readonly fetch?: typeof globalThis.fetch;
}

interface Confirming {
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  changed(): void;
  readonly team: TeamHost;
}

export interface OpenProject {
  readonly folder: string;
  readonly project: Project;
  readonly remoteKey: string | null;
}

type TeamRequest = Extract<Request, { method: `team${string}` | 'shareSession' | 'shareMemory' }>;

const INVITATION = { days: 7, uses: 10 };
const SERVER_PROBLEMS = {
  unreachable: 'The team server could not be reached. Check the address and your connection.',
  'not-supabase':
    'This address is not a Supabase project. It looks like https://your-project.supabase.co.',
  'wrong-key':
    'The project does not accept this key. Copy the publishable key of the same project.',
} as const;
const LINK_CHANGED =
  'Nothing was changed, because the project or its connection to the team changed meanwhile.';
/** The server does this, so that nobody can come back with a link they know. */
const INVITATIONS_NOTE =
  '\n\nOpen invitations to the workspace stop working. Create new ones if needed.';
const LISTING_CACHE_MS = 15_000;
const PROVIDER_NOTE =
  "Teammates' assistants can read it as well, which sends what they read to their providers.";

/** Team features of the extension. The only part of ContextMesh that uses the network. */
export class Team {
  #api: TeamApi | null = null;
  #listing: { readonly at: number; readonly workspaces: Workspace[] } | null = null;
  #check: { readonly at: number; readonly result: ServerCheck } | null = null;
  /** Raised when the listing may have changed. */
  #changes = 0;
  #problem: string | null = null;
  /** The problem is not one that repeating would solve. */
  #rejected = false;
  #running: Promise<void> | null = null;

  constructor(
    private readonly store: ContextStore,
    private readonly redactor: Redactor,
    private readonly host: Confirming,
    private readonly open: () => Promise<OpenProject>,
  ) {}

  async status(): Promise<TeamStatus> {
    const api = this.#connect();
    const { project, remoteKey } = await this.open();
    const link = this.store.team.getLink(project.id);
    let user: TeamUser | null = null;
    let workspaces: readonly Workspace[] = [];
    let problem = this.#problem;
    try {
      user = (await api?.user()) ?? null;
      if (api && user) workspaces = await this.#list(api);
    } catch (error) {
      problem = messageOf(error);
    }
    const check = api && !user ? await this.#checkServer(api.server) : null;
    if (link && user && link.userId !== user.id) {
      problem = 'This project was connected by another account. Disconnect it to use yours.';
    }
    problem ??= this.#strandedProblem(api && user && { server: api.server.url, userId: user.id });
    return {
      server: api?.server.url ?? null,
      setup: check && {
        ...check,
        hosted: api !== null && projectRef(api.server.url) !== null,
        ready: check.problem === null && check.database && check.github,
      },
      user,
      workspaces: workspaces.map((w) => describe(w, remoteKey)),
      link: link && this.#describeLink(link),
      problem,
    };
  }

  /** Every action that shares something, removes something or contacts a new server is confirmed. */
  async handle(request: TeamRequest): Promise<null | boolean> {
    this.#forgetListing();
    try {
      return await this.#act(request);
    } finally {
      this.#forgetListing(); // Read before the change.
    }
  }

  async #act(request: TeamRequest): Promise<null | boolean> {
    switch (request.method) {
      case 'teamSetServer': {
        const url = parseProjectAddress(request.url);
        if (url === null) {
          throw new UserError(
            'Enter the address of your Supabase project, such as https://your-project.supabase.co.',
          );
        }
        const key = request.key.trim();
        if (!isPublicKey(key)) {
          throw new UserError(
            'Enter the publishable key (sb_publishable_…). Never use a secret or service_role key here.',
          );
        }
        await this.#useServer({ url, key });
        return null;
      }
      case 'teamForgetServer':
        return this.#forgetServer();
      case 'teamSetupStep':
        return this.#setupStep(request.step);
      case 'teamCheckServer':
        this.#check = null;
        return null;
      case 'teamSignIn': {
        await this.#startSignIn(this.#requireApi());
        return null;
      }
      case 'teamSignOut':
        await this.#requireApi().signOut();
        this.#problem = null;
        return null;
      case 'teamCreateWorkspace': {
        const { api } = await this.#session();
        await api.createWorkspace(request.name);
        return null;
      }
      case 'teamJoin':
        await this.join(request.link);
        return null;
      case 'teamLink':
        return this.#link(request.workspaceId, request.projectId);
      case 'teamUnlink':
        return this.#unlink();
      case 'teamInvite':
        return this.#invite(request.workspaceId, request.role);
      case 'teamRevoke':
        await this.#requireApi().revokeInvitation(request.invitationId);
        return null;
      case 'teamSetRole': {
        const { api } = await this.#session();
        const member = this.#member(await this.#list(api), request.workspaceId, request.userId);
        const confirmed = await (request.role === 'owner'
          ? this.host.confirm(
              `Make ${member.name} an owner?`,
              'Owners can manage members and projects, remove anything shared, and delete the workspace.',
              'Make owner',
            )
          : this.host.confirm(
              `Change the role of ${member.name}?`,
              request.role === 'viewer'
                ? 'They can then only read what others share.' + INVITATIONS_NOTE
                : 'They can then share and claim tasks.' +
                    (member.role === 'owner' ? INVITATIONS_NOTE : ''),
              'Change role',
            ));
        if (confirmed) await api.setRole(request.workspaceId, request.userId, request.role);
        return null;
      }
      case 'teamRemoveMember': {
        const { api } = await this.#session();
        const { name } = this.#member(await this.#list(api), request.workspaceId, request.userId);
        const confirmed = await this.host.confirm(
          `Remove ${name} from the workspace?`,
          'They lose access. What they shared stays until you or they remove it, and copies they ' +
            'already have on their computer are deleted when their IDE next connects.' +
            INVITATIONS_NOTE,
          'Remove',
        );
        if (confirmed) await api.removeMember(request.workspaceId, request.userId);
        return null;
      }
      case 'teamSetAccess':
        return this.#setAccess(request.projectId, request.userIds);
      case 'teamLeave':
        return this.#leave(request.workspaceId);
      case 'teamDeleteWorkspace':
        return this.#deleteWorkspace(request.workspaceId);
      case 'teamShareActivity':
        return this.#shareActivity(request.share);
      case 'teamTask': {
        const { project } = await this.open();
        const outcome = await this.#sync().act(
          project.id,
          request.action === 'claim'
            ? {
                type: 'claim',
                key: request.key,
                title: request.title === '' ? request.key : request.title,
                agent: 'you',
                gitBranch: null,
              }
            : { type: 'release', key: request.key, done: request.action === 'done' },
        );
        if (!outcome.ok) throw new UserError(outcome.message);
        await this.#resync();
        return null;
      }
      case 'shareSession':
        return this.#shareSession(request.sessionId, request.share);
      case 'shareMemory':
        return this.#shareMemory(request.id, request.scope);
      case 'teamRemoveItem':
        return this.#removeItem(request.kind, request.id);
      case 'team':
        return null; // Answered by `status`.
    }
  }

  /** Accepts an invitation that was pasted, or opened as a link. */
  async join(text: string): Promise<void> {
    const invitation = parseInvitation(text);
    if (!invitation) throw new UserError('This is not a complete ContextMesh invitation link.');
    const { server, token } = invitation;
    if (this.#connect()?.server.url !== server.url) {
      if (!(await this.#useServer(server))) return;
    }
    const api = this.#requireApi();
    const user = await api.user();
    if (!user) {
      // Joined when signing in is finished.
      await this.host.team.secrets.setItem(PENDING_KEY, text.trim());
      await this.#startSignIn(api);
      return;
    }
    const { workspace, role, name } = await api.previewInvitation(token);
    const confirmed = await this.host.confirm(
      `Join "${workspace}"?`,
      `You join as "${name}" on ${server.url}${role === 'viewer' ? ', and can only read' : ''}. ` +
        'Members of the workspace see this name. Nothing of yours is shared until you choose it.',
      'Join',
    );
    if (confirmed) await api.acceptInvitation(token);
    this.#forgetListing();
    this.host.changed();
  }

  /**
   * Fails if something is still on a server although it was deleted or made private here, and the
   * present login cannot remove it.
   */
  async checkWithdrawn(): Promise<void> {
    const api = this.#connect();
    const user = await api?.user();
    const problem = this.#strandedProblem(
      api && user ? { server: api.server.url, userId: user.id } : null,
    );
    if (problem !== null) throw new UserError(problem);
  }

  #strandedProblem(account: Account | null): string | null {
    const count = this.store.team.countStranded(account);
    return count === 0
      ? null
      : `Done on this computer, but ${count === 1 ? '1 item is' : `${count} items are`} still on a ` +
          'team server, because you are not signed in with the account that shared it. Sign in with ' +
          'that account to remove it there.';
  }

  /** Handles the browser's return to the IDE. */
  async finishSignIn(code: string): Promise<void> {
    await this.#requireApi().finishSignIn(code);
    this.#forgetListing();
    this.#problem = null;
    this.host.changed();
    const { secrets } = this.host.team;
    const pending = await secrets.getItem(PENDING_KEY);
    if (pending !== null) {
      await secrets.removeItem(PENDING_KEY);
      await this.join(pending);
    }
  }

  /** Synchronizes the open project. Concurrent calls share one run. Problems appear in the status. */
  sync(): Promise<void> {
    this.#running ??= this.#runSync().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  idle(): Promise<void> {
    return this.#running ?? Promise.resolve();
  }

  /** Whether there is a server to synchronize with. Does not use the network. */
  get configured(): boolean {
    return this.#connect() !== null;
  }

  /** Carries out requests of assistants. Cheap if there are none. */
  async answerRequests(): Promise<void> {
    if (!this.store.team.hasRequests() || !this.configured) return;
    const { project } = await this.open();
    if ((await this.#sync().answerRequests(project.id)) > 0) await this.sync();
  }

  async #runSync(): Promise<void> {
    const before = this.#problem;
    let synced = false;
    try {
      const api = this.#connect();
      if (!api || !(await api.user())) return;
      const { folder, project } = await this.open();
      const outcome = await this.#sync().run(project, folder);
      this.#rejected = false;
      this.#problem =
        outcome === 'no-access' ? 'You no longer have access to the team project.' : null;
      synced = outcome === 'synced';
    } catch (error) {
      this.#problem = messageOf(error);
      this.#rejected = error instanceof TeamError && error.reason === 'removed';
    }
    if (synced || before !== this.#problem) this.host.changed();
  }

  // --- Actions --------------------------------------------------------------------

  /** Returns false if the user declined. */
  async #useServer(server: TeamServer): Promise<boolean> {
    const links = this.store.team.listLinks().filter((link) => link.server !== server.url);
    const confirmed = await this.host.confirm(
      `Use the team server ${new URL(server.url).host}?`,
      'Whoever runs this server can read everything that is shared with teams on it. Only continue ' +
        'if you trust them.' +
        (links.length > 0
          ? `\n\n${links.length} projects stay connected to another server and are not updated meanwhile.`
          : ''),
      'Use this server',
    );
    if (!confirmed) return false;
    this.#check = null;
    const { problem } = await this.#checkServer(server);
    if (problem !== null) throw new UserError(SERVER_PROBLEMS[problem]);
    await this.host.team.setServer(server);
    return true;
  }

  async #forgetServer(): Promise<null> {
    const api = this.#requireApi();
    const links = this.store.team.listLinks().filter((link) => link.server === api.server.url);
    const confirmed = await this.host.confirm(
      'Use another team server?',
      `You are signed out of ${new URL(api.server.url).host}, and can then enter another one. Nothing on ` +
        'the server is deleted.' +
        (links.length > 0
          ? `\n\n${links.length === 1 ? '1 project stays' : `${links.length} projects stay`} connected to it, ` +
            'and what you shared stays there. Disconnect them first to withdraw it.'
          : ''),
      'Use another server',
    );
    if (!confirmed) return null;
    await api.signOut();
    await this.host.team.setServer(null);
    return null;
  }

  /** Opens the page where a step of the setup is done, and copies what has to be entered there. */
  async #setupStep(step: Extract<TeamRequest, { method: 'teamSetupStep' }>['step']): Promise<null> {
    const { team } = this.host;
    const url = this.#connect()?.server.url ?? null;
    const ref = url === null ? null : projectRef(url);
    const open = (page: string): Promise<void> =>
      team.openBrowser(
        ref === null
          ? 'https://supabase.com/dashboard/projects'
          : `https://supabase.com/dashboard/project/${ref}/${page}`,
      );
    switch (step) {
      case 'project':
        await team.openBrowser('https://supabase.com/dashboard/projects');
        return null;
      case 'database':
        await team.copy(await team.databaseScript());
        await open('sql/new');
        return null;
      case 'github-app':
        if (url === null) throw new UserError('No team server is set.');
        await team.copy(`${url}/auth/v1/callback`);
        await team.openBrowser('https://github.com/settings/applications/new');
        return null;
      case 'provider':
        await open('auth/providers');
        return null;
      case 'redirects':
        await open('auth/url-configuration');
        return null;
      case 'copy-redirect-vscode':
        await team.copy('vscode://contextmesh.contextmesh/auth');
        return null;
      case 'copy-redirect-antigravity':
        await team.copy('antigravity-ide://contextmesh.contextmesh/auth');
        return null;
    }
  }

  /** The browser would only show an error page if the server is not ready. */
  async #startSignIn(api: TeamApi): Promise<void> {
    this.#check = null;
    const { problem, database, github } = await this.#checkServer(api.server);
    if (problem !== null) throw new UserError(SERVER_PROBLEMS[problem]);
    if (!database || !github) {
      throw new UserError(
        'This team server is not completely set up yet. See the steps under Team.',
      );
    }
    await this.host.team.openBrowser(await api.startSignIn(this.host.team.returnAddress));
  }

  async #checkServer(server: TeamServer): Promise<ServerCheck> {
    if (!this.#check || Date.now() - this.#check.at > LISTING_CACHE_MS) {
      this.#check = { at: Date.now(), result: await checkServer(server, this.host.team.fetch) };
    }
    return this.#check.result;
  }

  async #link(workspaceId: string, projectId: string | null): Promise<null> {
    const { api, user } = await this.#session();
    const { project, remoteKey } = await this.open();
    const workspace = await this.#workspace(api, workspaceId);
    const target = workspace.projects.find((p) => p.id === projectId);
    if (projectId !== null && !target) throw new UserError('This project no longer exists.');
    const confirmed = await this.host.confirm(
      `Connect "${project.name}" to ${target ? `"${target.name}" in ` : ''}"${workspace.name}"?`,
      (target
        ? ''
        : `Members see the project's name${remoteKey === null ? '' : ` and Git address (${remoteKey})`}. `) +
        'Your conversations and memories stay private until you share them one by one.\n\n' +
        'Assistants connected to this project can read what teammates share, and can claim tasks in ' +
        'your name, which the team sees.',
      'Connect',
    );
    if (!confirmed) return null;
    const remoteId = target?.id ?? (await api.createProject(workspaceId, project.name, remoteKey));
    this.store.upsertProject(project);
    this.store.team.link({
      projectId: project.id,
      server: api.server.url,
      userId: user.id,
      workspaceId,
      workspaceName: workspace.name,
      remoteId,
      remoteName: target?.name ?? project.name,
      role: workspace.role,
    });
    await this.#resync();
    return null;
  }

  async #unlink(): Promise<null> {
    const { project } = await this.open();
    const confirmed = await this.host.confirm(
      'Disconnect this project from the team?',
      'What you shared from it is withdrawn from the server, and the copy of what teammates shared ' +
        'is deleted from this computer. Teammates may have read or copied it already.',
      'Disconnect',
    );
    if (!confirmed) return null;
    this.store.team.unlink(project.id);
    await this.#resync(); // Withdraws.
    return null;
  }

  async #setAccess(projectId: string, userIds: readonly string[] | null): Promise<null> {
    const { api } = await this.#session();
    const workspace = (await this.#list(api)).find((w) =>
      w.projects.some((p) => p.id === projectId),
    );
    const project = workspace?.projects.find((p) => p.id === projectId);
    if (!workspace || !project) throw new UserError('This project no longer exists.');
    const { access } = project;
    const added =
      access === null || userIds === null ? [] : userIds.filter((id) => !access.includes(id));
    if (access !== null && (userIds === null || added.length > 0)) {
      const names = added.map((id) => this.#member([workspace], workspace.id, id).name).join(', ');
      const confirmed = await this.host.confirm(
        `Give ${userIds === null ? `everyone in "${workspace.name}"` : names} access to "${project.name}"?`,
        'They can then read everything that is shared in this project, including what was shared ' +
          'before now.',
        'Give access',
      );
      if (!confirmed) return null;
    }
    await api.setProjectAccess(projectId, userIds);
    return null;
  }

  async #invite(workspaceId: string, role: 'member' | 'viewer'): Promise<boolean> {
    const { api } = await this.#session();
    const workspace = await this.#workspace(api, workspaceId);
    const confirmed = await this.host.confirm(
      `Create an invitation to "${workspace.name}"?`,
      `Anyone who has the link can join as a ${role} during the next ${INVITATION.days} days, up to ` +
        `${INVITATION.uses} people. Send it privately. You can revoke it at any time.`,
      'Copy link',
    );
    if (!confirmed) return false;
    const { token, hash } = createToken();
    await api.createInvitation(workspaceId, { hash, role, ...INVITATION });
    const server = this.host.team.server();
    if (!server) throw new UserError('No team server is set.');
    await this.host.team.copy(formatInvitation(this.host.team.scheme, { server, token }));
    return true;
  }

  async #leave(workspaceId: string): Promise<null> {
    const { api, user } = await this.#session();
    const workspace = await this.#workspace(api, workspaceId);
    const confirmed = await this.host.confirm(
      `Leave "${workspace.name}"?`,
      'Everything you shared in it is deleted from the server. To return you need an invitation.',
      'Leave',
    );
    if (!confirmed) return null;
    await api.removeMember(workspaceId, user.id);
    this.#unlinkWorkspace(workspaceId);
    return null;
  }

  async #deleteWorkspace(workspaceId: string): Promise<null> {
    const { api } = await this.#session();
    const workspace = await this.#workspace(api, workspaceId);
    const confirmed = await this.host.confirm(
      `Delete "${workspace.name}" for everyone?`,
      'Its projects, tasks and everything shared in it are deleted from the server. This cannot be ' +
        "undone. Everyone's own conversations and memories stay on their computers.",
      'Delete workspace',
    );
    if (!confirmed) return null;
    await api.deleteWorkspace(workspaceId);
    this.#unlinkWorkspace(workspaceId);
    return null;
  }

  #unlinkWorkspace(workspaceId: string): void {
    for (const link of this.store.team.listLinks()) {
      if (link.workspaceId === workspaceId) this.store.team.unlink(link.projectId);
    }
  }

  async #shareActivity(share: boolean): Promise<null> {
    const { project } = await this.open();
    const link = this.#requireLink(project);
    const confirmed =
      !share ||
      (await this.host.confirm(
        'Share what you are working on?',
        `Members who can see "${link.remoteName}" then see, while this project is open: which ` +
          'assistants you used recently, your Git branch, and the names of files with uncommitted ' +
          'changes. No file contents.',
        'Share activity',
      ));
    if (!confirmed) return null;
    if (!this.store.team.setShareActivity(link, share)) throw new UserError(LINK_CHANGED);
    await this.#resync();
    return null;
  }

  async #shareSession(sessionId: string, share: boolean): Promise<null> {
    const { project } = await this.open();
    const link = this.#requireLink(project);
    if (share) {
      const { messages } = this.store.getDigest(sessionId);
      const confirmed = await this.host.confirm(
        `Share this conversation with "${link.workspaceName}"?`,
        `All ${messages} messages, and those added later, are uploaded to ${link.server}, where ` +
          `everyone with access to "${link.remoteName}" can read them. ${PROVIDER_NOTE} Tool calls ` +
          'and their output are not included.\n\nCommon credentials are removed, but not reliably ' +
          'all. Read the conversation first. You can withdraw it later, but not what others have ' +
          'read by then.',
        'Share',
      );
      if (!confirmed) return null;
    }
    if (!this.store.team.shareSession(link, sessionId, share)) throw new UserError(LINK_CHANGED);
    await this.#resync();
    return null;
  }

  async #shareMemory(id: string, scope: 'project' | 'workspace' | null): Promise<null> {
    const { project } = await this.open();
    const link = this.#requireLink(project);
    const memory = this.store.getMemory(project.id, id);
    if (!memory) throw new UserError('This memory no longer exists.');
    if (scope !== null) {
      const audience =
        scope === 'project'
          ? `everyone with access to "${link.remoteName}"`
          : `every member of "${link.workspaceName}", in all its projects,`;
      const confirmed = await this.host.confirm(
        `Share "${memory.title}"?`,
        `It is uploaded to ${link.server}, where ${audience} can read it. ${PROVIDER_NOTE}`,
        'Share',
      );
      if (!confirmed) return null;
    }
    if (!this.store.team.shareMemory(link, id, scope)) throw new UserError(LINK_CHANGED);
    await this.#resync();
    return null;
  }

  async #removeItem(kind: 'session' | 'memory', id: string): Promise<null> {
    const { api } = await this.#session();
    const { project } = await this.open();
    const link = this.#requireLink(project);
    const target = parseTeamId(id);
    if (!target) throw new UserError('This was not shared by a teammate.');
    // Knowledge shared with the whole workspace can belong to another project.
    const remoteId =
      kind === 'session'
        ? link.remoteId
        : this.store.team
            .memories(link.remoteId)
            .find((m) => m.owner_id === target.ownerId && m.id === target.id)?.project_id;
    const confirmed = await this.host.confirm(
      'Remove this for the whole team?',
      target.ownerId === link.userId
        ? 'It is deleted from the server. The original stays where you shared it from, and becomes ' +
            'private there.'
        : 'It is deleted from the server, and cannot be shared with this project again. Its author ' +
            'keeps the original.',
      'Remove',
    );
    if (!confirmed) return null;
    const removed =
      remoteId !== undefined && (await api.unshare(remoteId, kind, target.ownerId, target.id));
    if (!removed) throw new UserError('It is already gone, or you may not remove it.');
    await this.#resync();
    return null;
  }

  /** A run that has started already may have passed the point where it would notice the change. */
  async #resync(): Promise<void> {
    await this.idle();
    await this.sync();
    if (this.#problem === null) {
      await this.checkWithdrawn();
      return;
    }
    this.host.changed();
    if (this.#rejected) throw new UserError(this.#problem);
    throw new UserError(
      `Saved here, but the team server does not have it yet. ${this.#problem} This is repeated ` +
        'while the project is open.',
    );
  }

  // --- Internals ---------------------------------------------------------------------

  /** The client for the server that is set at the moment. Does not use the network. */
  #connect(): TeamApi | null {
    const server = this.host.team.server();
    if (!server) return (this.#api = null);
    if (this.#api?.server.url !== server.url || this.#api.server.key !== server.key) {
      this.#check = null;
      this.#api = new TeamApi(server, this.host.team.secrets, this.host.team.fetch);
      this.#forgetListing();
      this.#problem = null;
    }
    return this.#api;
  }

  #requireApi(): TeamApi {
    const api = this.#connect();
    if (!api) throw new UserError('No team server is set.');
    return api;
  }

  async #session(): Promise<{ readonly api: TeamApi; readonly user: TeamUser }> {
    const api = this.#requireApi();
    const user = await api.user();
    if (!user) throw new UserError('Sign in first.');
    return { api, user };
  }

  #sync(): TeamSync {
    return new TeamSync(this.store, this.#requireApi(), this.redactor);
  }

  async #list(api: TeamApi): Promise<Workspace[]> {
    if (!this.#listing || Date.now() - this.#listing.at > LISTING_CACHE_MS) {
      const changes = this.#changes;
      const workspaces = await api.listWorkspaces();
      // Something may have changed while the server was answering.
      if (changes === this.#changes) this.#listing = { at: Date.now(), workspaces };
      return workspaces;
    }
    return this.#listing.workspaces;
  }

  #forgetListing(): void {
    this.#listing = null;
    this.#changes += 1;
  }

  async #workspace(api: TeamApi, id: string): Promise<Workspace> {
    const workspace = (await this.#list(api)).find((w) => w.id === id);
    if (!workspace) throw new UserError('This workspace no longer exists.');
    return workspace;
  }

  #member(workspaces: readonly Workspace[], workspaceId: string, userId: string) {
    const member = workspaces
      .find((w) => w.id === workspaceId)
      ?.members.find((m) => m.user_id === userId);
    if (!member) throw new UserError('This person is no longer a member.');
    return member;
  }

  #requireLink(project: Project): TeamLink {
    const link = this.store.team.getLink(project.id);
    if (!link) throw new UserError('Connect this project to a team first.');
    return link;
  }

  #describeLink(link: TeamLink): NonNullable<TeamStatus['link']> {
    const view = new TeamView(this.store, link);
    return {
      workspaceId: link.workspaceId,
      workspaceName: link.workspaceName,
      projectId: link.remoteId,
      projectName: link.remoteName,
      role: link.role,
      shareActivity: link.shareActivity,
      syncedAt: link.syncedAt,
      activity: view.activity(),
      tasks: view.tasks(),
    };
  }
}

const PENDING_KEY = 'contextmesh.pendingInvitation';

function describe(workspace: Workspace, remoteKey: string | null): TeamWorkspace {
  return {
    id: workspace.id,
    name: workspace.name,
    role: workspace.role,
    members: workspace.members.map((m) => ({ userId: m.user_id, name: m.name, role: m.role })),
    projects: workspace.projects.map((p) => ({
      id: p.id,
      name: p.name,
      matches: remoteKey !== null && p.remote_key === remoteKey,
      access: p.access,
    })),
    invitations: workspace.invitations.map((i) => ({
      id: i.id,
      role: i.role,
      usesLeft: i.uses_left,
      expiresAt: i.expires_at,
    })),
  };
}

function messageOf(error: unknown): string {
  return error instanceof TeamError || error instanceof UserError
    ? error.message
    : `Something went wrong (${error instanceof Error ? error.name : 'unknown error'}).`;
}
