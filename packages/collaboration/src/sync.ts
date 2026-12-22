import type {
  Project,
  Session,
  TaskAction,
  TaskOutcome,
  TeamMember,
  TeamMemory,
} from '@contextmesh/contracts';
import { readWorkingState } from '@contextmesh/core';
import type { Redactor } from '@contextmesh/security';
import { withdrawnAt } from '@contextmesh/storage';
import type { Account, ContextStore, Share, TeamLink } from '@contextmesh/storage';
import { PULL_LIMITS, TeamError, removed, type Pull, type TeamApi } from './api.js';
import type { WorkingActivity } from './types.js';

export type SyncOutcome =
  /** Not linked, or linked by another account. */
  | 'inactive'
  | 'synced'
  /** Access was lost. The link and the local copy have been deleted. */
  | 'no-access';

const BATCH = 200;
const MAX_MESSAGE = 50_000;
const MAX_FILES = 200;
const MAX_FILE_TEXT = 18_000;
/** After this many problems with single items, the others wait for the next run. */
const MAX_FAILURES = 10;
/** An upload that seemed to fail can still arrive, but not after this. */
const SETTLE_MS = 2 * 60_000;
const ACTIVE_AGENT_MS = 30 * 60_000;

/** Collects problems with single items, so that they do not hold up the others. */
class Attempts {
  readonly failures: unknown[] = [];

  get exhausted(): boolean {
    return this.failures.length >= MAX_FAILURES;
  }

  /** Whether `work` returned true. */
  async try(work: () => Promise<boolean>): Promise<boolean> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof TeamError && error.reason === 'unreachable') throw error;
      this.failures.push(error);
      return false;
    }
  }

  finish<T>(outcome: T): T {
    if (this.failures.length > 0) throw this.failures[0];
    return outcome;
  }
}

/**
 * Keeps one linked project and its server copy in agreement: withdraws what is no longer shared,
 * sends what is new in shared conversations, and fetches what teammates shared.
 *
 * Every step can be repeated, so a failure or a second IDE doing the same does no harm.
 */
export class TeamSync {
  constructor(
    private readonly store: ContextStore,
    private readonly api: TeamApi,
    private readonly redactor: Redactor,
    private readonly readState = readWorkingState,
  ) {}

  async run(project: Project, folder: string): Promise<SyncOutcome> {
    const account = await this.#account();
    if (!account) throw new TeamError('Sign in to continue.');
    const attempts = new Attempts();
    // First and for all projects, because withdrawing must also work after unlinking.
    await this.#withdraw(account, attempts);

    const { team } = this.store;
    const link = this.#activeLink(project.id, account);
    if (!link) return attempts.finish('inactive');
    let shares = team.listShares(account, link.remoteId);
    let state = await this.api.pull(link.remoteId, link.version);
    if (!state) {
      team.unlink(project.id);
      return attempts.finish('no-access');
    }
    await attempts.try(() => this.#reportActivity(link, account, folder));
    if (state.role !== 'viewer' && (await this.#send(link, account, attempts))) {
      shares = team.listShares(account, link.remoteId);
      state = await this.api.pull(link.remoteId, null);
    }
    await this.#receive(link, account, state, shares, attempts);
    return attempts.finish('synced');
  }

  /** Carries out what assistants asked for. Returns how many requests there were. */
  async answerRequests(projectId: string): Promise<number> {
    const requests = this.store.team.takeRequests(projectId);
    for (const { id, action } of requests) {
      let outcome: TaskOutcome;
      try {
        outcome = await this.act(projectId, action);
      } catch (error) {
        const message = error instanceof TeamError ? error.message : 'Something went wrong.';
        outcome = { ok: false, message };
      }
      this.store.team.answerRequest(id, outcome);
    }
    return requests.length;
  }

  async act(projectId: string, action: TaskAction): Promise<TaskOutcome> {
    const account = await this.#account();
    if (!account) return { ok: false, message: 'The user is not signed in to the team server.' };
    const link = this.#activeLink(projectId, account);
    if (!link) return { ok: false, message: 'This project is not connected to a team.' };

    if (action.type === 'release') {
      const released = await this.api.releaseTask(
        link.remoteId,
        this.#redact(action.key, 100),
        action.done,
      );
      return released
        ? { ok: true, message: action.done ? 'Marked as done.' : 'Released.' }
        : { ok: false, message: 'You do not hold an open claim on this task.' };
    }
    const task = await this.api.claimTask(link.remoteId, {
      type: 'claim',
      key: this.#redact(action.key, 100),
      title: this.#redact(action.title, 300),
      agent: this.#redact(action.agent, 200),
      gitBranch: action.gitBranch === null ? null : this.#redact(action.gitBranch, 300),
    });
    if (task.claimed_by === account.userId) return { ok: true, message: 'Claimed.' };
    const isHolder = (member: TeamMember): boolean => member.user_id === task.claimed_by;
    // Someone who joined just now is not in the local copy yet.
    const holder =
      this.store.team.members(link.remoteId).find(isHolder) ??
      (await this.api.listWorkspaces()).flatMap((w) => w.members).find(isHolder);
    return {
      ok: false,
      message:
        `Not claimed: ${holder?.name ?? 'a teammate'} has been working on it since ` +
        (task.claimed_at ?? 'an unknown time') +
        `${task.git_branch === null ? '' : ` on branch ${task.git_branch}`}.`,
    };
  }

  async #account(): Promise<Account | null> {
    const user = await this.api.user();
    return user && { server: this.api.server.url, userId: user.id };
  }

  #activeLink(projectId: string, account: Account): TeamLink | null {
    const link = this.store.team.getLink(projectId);
    return link?.server === account.server && link.userId === account.userId ? link : null;
  }

  /**
   * Whether the user is still signed in with this account and connected to this team project. Asked
   * before everything that is sent, because both can change while a run waits for the server.
   */
  async #isCurrent(link: TeamLink, account: Account): Promise<boolean> {
    return (
      (await this.#isSignedIn(account)) &&
      this.#activeLink(link.projectId, account)?.remoteId === link.remoteId
    );
  }

  async #isSignedIn(account: Account): Promise<boolean> {
    return (await this.#account())?.userId === account.userId;
  }

  async #withdraw(account: Account, attempts: Attempts): Promise<void> {
    const { team } = this.store;
    for (const share of team.listWithdrawn(account)) {
      // Removed twice, in case an upload that seemed to have failed arrived after the first time.
      const before = withdrawnAt(share);
      if (before !== null && Math.abs(Date.now() - before) < SETTLE_MS) continue;
      if (attempts.exhausted || !(await this.#isSignedIn(account))) return;
      await attempts.try(async () => {
        if (share.kind === 'activity') await this.api.reportActivity(share.remoteId, null);
        // Returns false if it is not there any more, for example because an owner removed it.
        else await this.api.unshare(share.remoteId, share.kind, account.userId, share.id);
        if (before === null) team.markWithdrawn(account, share);
        else team.deleteShare(account, share);
        return true;
      });
    }
  }

  async #reportActivity(link: TeamLink, account: Account, folder: string): Promise<boolean> {
    if (!link.shareActivity) return false;
    const state = await this.readState(folder);
    const since = new Date(Date.now() - ACTIVE_AGENT_MS).toISOString();
    const active = this.store
      .listSessions(link.projectId)
      .filter((session) => (session.updatedAt ?? '') > since);
    const activity: WorkingActivity = {
      agents: [...new Set(active.map((session) => session.agentId))],
      branch: state?.branch ? this.#redact(state.branch, 300) : null,
      files: this.#limitFiles(state?.files ?? []),
    };
    if (!(await this.#isCurrent(link, account))) return false;
    if (!this.store.team.getLink(link.projectId)?.shareActivity) return false; // Switched off meanwhile.
    const share = { remoteId: link.remoteId, kind: 'activity' as const, id: '', pushed: 0 };
    this.store.team.putShare(account, { ...share, state: '' });
    await this.api.reportActivity(link.remoteId, activity);
    return true;
  }

  /** The server refuses longer lists. */
  #limitFiles(files: readonly string[]): string[] {
    const result: string[] = [];
    let left = MAX_FILE_TEXT;
    for (const file of files.slice(0, MAX_FILES)) {
      const text = this.#redact(file, 1000);
      left -= text.length;
      if (left < 0) break;
      result.push(text);
    }
    return result;
  }

  /** Returns whether anything was sent. */
  async #send(link: TeamLink, account: Account, attempts: Attempts): Promise<boolean> {
    let sent = false;
    const { team } = this.store;
    for (const session of this.store.listSessions(link.projectId)) {
      if (attempts.exhausted) return sent;
      if (session.ownership.visibility !== 'workspace') continue;
      const done = await attempts.try(() =>
        this.#unlessRemoved(
          () => this.#sendSession(link, account, session),
          () => {
            this.#makePrivate(link, account, 'session', session.id);
          },
        ),
      );
      sent ||= done;
    }
    for (const id of team.memoryScopes(link.projectId).keys()) {
      if (attempts.exhausted) return sent;
      const done = await attempts.try(() =>
        this.#unlessRemoved(
          () => this.#sendMemory(link, account, id),
          () => {
            this.#makePrivate(link, account, 'memory', id);
          },
        ),
      );
      sent ||= done;
    }
    return sent;
  }

  /** What an owner removed for the team stays removed, so it is not shared here any more either. */
  async #unlessRemoved(send: () => Promise<boolean>, makePrivate: () => void): Promise<boolean> {
    try {
      return await send();
    } catch (error) {
      if (error instanceof TeamError && error.reason === 'removed') makePrivate();
      throw error;
    }
  }

  #makePrivate(link: TeamLink, account: Account, kind: 'session' | 'memory', id: string): void {
    const { team } = this.store;
    if (kind === 'session') team.shareSession(link, id, false);
    else team.shareMemory(link, id, null);
    // Otherwise it would count as sent already if the user shares it again.
    const share = team.getShare(account, link.remoteId, kind, id);
    if (share) team.markWithdrawn(account, share);
  }

  async #sendMemory(link: TeamLink, account: Account, id: string): Promise<boolean> {
    const { team } = this.store;
    const isSent = (scope: string | undefined): boolean =>
      team.getShare(account, link.remoteId, 'memory', id)?.state === scope;
    if (isSent(team.memoryScopes(link.projectId).get(id))) return false;
    if (!(await this.#isCurrent(link, account))) return false;
    // Read only now: the user may have withdrawn consent while others were sent.
    const scope = team.memoryScopes(link.projectId).get(id);
    const memory = this.store.getMemory(link.projectId, id);
    if (!memory || scope === undefined || isSent(scope)) return false;
    const redacted = {
      ...memory,
      title: this.#redact(memory.title, 500),
      body: this.#redact(memory.body, 100_000),
      createdBy: this.#redact(memory.createdBy, 200),
    };
    const share = { remoteId: link.remoteId, kind: 'memory' as const, id, pushed: 0 };
    // Noted before sending: if we are interrupted, it can still be withdrawn.
    team.putShare(account, { ...share, state: '' });
    await this.api.shareMemory(link.remoteId, redacted, scope === 'workspace');
    team.putShare(account, { ...share, state: scope });
    return true;
  }

  async #sendSession(link: TeamLink, account: Account, session: Session): Promise<boolean> {
    const { team } = this.store;
    const title =
      session.title ?? this.store.getDigest(session.id).firstUserMessage ?? '(untitled)';
    const metadata = {
      id: session.id,
      agent_id: session.agentId,
      title: this.#redact(title, 200),
      git_branch: session.gitBranch === null ? null : this.#redact(session.gitBranch, 300),
      updated_at: session.updatedAt,
    };
    const state = JSON.stringify(metadata);
    let share = team.getShare(account, link.remoteId, 'session', session.id);
    if (share && withdrawnAt(share) !== null) share = null;
    let sent = false;
    for (;;) {
      const batch = team.listMessagesAfter(session.id, share?.pushed ?? 0, BATCH);
      if (batch.length === 0 && share?.state === state) return sent;
      if (!(await this.#isCurrent(link, account))) return sent;
      // The user may have withdrawn consent, or moved the session, since the last batch.
      const current = this.store.getSession(session.id);
      if (current?.ownership.visibility !== 'workspace' || current.projectId !== link.projectId) {
        return sent;
      }
      const base = { remoteId: link.remoteId, kind: 'session' as const, id: session.id };
      if (!share) team.putShare(account, { ...base, pushed: 0, state: '' });
      await this.api.shareSession(
        link.remoteId,
        metadata,
        batch.map(({ message }) => ({
          id: message.id,
          role: message.role,
          body: this.#redact(message.text, MAX_MESSAGE),
          sent_at: message.timestamp,
        })),
      );
      share = { ...base, pushed: batch.at(-1)?.seq ?? share?.pushed ?? 0, state };
      team.putShare(account, share);
      sent = true;
    }
  }

  /**
   * Makes things private that are not on the server any more, because an owner or the user, at
   * another computer, removed them. `shares` must have been read before `content` was requested.
   */
  #noticeRemoved(
    link: TeamLink,
    account: Account,
    content: NonNullable<NonNullable<Pull>['content']>,
    shares: readonly Share[],
  ): boolean {
    const { team } = this.store;
    const present = {
      session: content.sessions,
      memory: content.memories.filter((m) => m.project_id === link.remoteId),
    };
    const complete = {
      session: content.sessions.length < PULL_LIMITS.session,
      memory: content.memories.length < PULL_LIMITS.memory,
    };
    let noticed = false;
    for (const { kind, id, state } of shares) {
      if (kind === 'activity' || state === '' || !complete[kind]) continue;
      if (present[kind].some((item) => item.owner_id === account.userId && item.id === id))
        continue;
      const now = team.getShare(account, link.remoteId, kind, id);
      if (!now || withdrawnAt(now) !== null || now.state !== state) continue;
      const shared =
        kind === 'session'
          ? this.store.getSession(id)?.ownership.visibility === 'workspace'
          : team.memoryScopes(link.projectId).has(id);
      if (!shared) continue;
      this.#makePrivate(link, account, kind, id);
      noticed = true;
    }
    return noticed;
  }

  async #receive(
    link: TeamLink,
    account: Account,
    state: Pull,
    shares: readonly Share[],
    attempts: Attempts,
  ): Promise<void> {
    if (!state) return; // Access was lost just now. The next run deals with it.
    const { team } = this.store;
    // The user can disconnect at any time, and nothing may be stored after that.
    const linked = (): boolean => team.getLink(link.projectId)?.remoteId === link.remoteId;
    if (!linked()) return;
    // The user's own items are here already, unless they come from another computer.
    const isLocal = (kind: 'session' | 'memory', item: { owner_id: string; id: string }): boolean =>
      item.owner_id === account.userId &&
      team.getShare(account, link.remoteId, kind, item.id) !== null;

    team.putActivity(link.remoteId, state.activity);
    if (state.content) {
      const { members, tasks } = state.content;
      const sessions = state.content.sessions.filter((s) => !isLocal('session', s));
      // Someone can share the same memory from two projects. That of this project counts.
      const memories = new Map<string, TeamMemory>();
      for (const memory of state.content.memories) {
        const key = `${memory.owner_id} ${memory.id}`;
        if (isLocal('memory', memory)) continue;
        if (!memories.has(key) || memory.project_id === link.remoteId) memories.set(key, memory);
      }
      if (this.#noticeRemoved(link, account, state.content, shares)) {
        attempts.failures.push(removed());
      }
      team.putContent(link.remoteId, {
        members,
        tasks,
        sessions,
        memories: [...memories.values()],
      });
      for (const session of sessions) {
        let last = team.lastOrdinal(link.remoteId, session);
        while (last < session.messages) {
          const messages = await this.api.readMessages(
            link.remoteId,
            session.owner_id,
            session.id,
            last,
          );
          if (!linked()) return;
          if (messages.length === 0) break; // Withdrawn meanwhile.
          team.putMessages(link.remoteId, session, messages);
          last = messages.at(-1)?.ordinal ?? last;
        }
      }
    }
    // Last, so that an interrupted run fetches the content again.
    team.markSynced(link.projectId, { role: state.role, version: state.version });
  }

  /** Text was redacted when it was stored. Again, because the rules may have improved since. */
  #redact(text: string, limit: number): string {
    // Postgres refuses NUL and halves of surrogate pairs, which cutting can leave behind.
    return this.redactor
      .redact(text)
      .text.replaceAll('\0', '')
      .slice(0, limit)
      .replace(/\p{Surrogate}/gu, '\uFFFD');
  }
}
