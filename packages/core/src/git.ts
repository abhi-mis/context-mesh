import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { findGit } from './find-git.js';

const run = promisify(execFile);
let executable: string | null = null;

/** Rejects if Git is not installed. */
async function runGit(
  args: readonly string[],
  options: { readonly cwd: string; readonly timeout: number; readonly maxBuffer?: number },
): Promise<string> {
  executable ??= findGit();
  if (executable === null) throw new Error('Git was not found');
  // A repository's own configuration can name a program to run as file system monitor.
  const safe = ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args];
  return (await run(executable, safe, { ...options, windowsHide: true })).stdout;
}

export interface GitInfo {
  /** Root of this checkout. */
  readonly root: string;
  /** Shared .git directory; identical for all worktrees of one clone. */
  readonly commonDir: string;
  readonly remotes: ReadonlyMap<string, string>;
}

/**
 * Null if `cwd` is missing, is not in a repository, or git is not installed. Throws if git does not
 * answer in time: taking that for "no repository" would file a session under the wrong project.
 */
export async function readGitInfo(cwd: string, timeout = 10_000): Promise<GitInfo | null> {
  const git = async (...args: string[]): Promise<string> =>
    (await runGit(args, { cwd, timeout })).trim();
  const orElse =
    <T>(fallback: T) =>
    (error: unknown): T => {
      if (error instanceof Error && 'killed' in error && error.killed === true) {
        throw new Error('git did not respond in time', { cause: error });
      }
      return fallback;
    };

  const [paths, config] = await Promise.all([
    git('rev-parse', '--show-toplevel', '--git-common-dir').catch(orElse(null)),
    // Exits 1 if there are no remotes.
    git('config', '--get-regexp', '^remote\\..*\\.url$').catch(orElse('')),
  ]);
  const [root, commonDir] = paths?.split(/\r?\n/) ?? [];
  if (!root || !commonDir) return null;

  const remotes = new Map<string, string>();
  for (const line of config.split('\n')) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
    if (match?.[1] && match[2] && !remotes.has(match[1])) remotes.set(match[1], match[2]);
  }
  return { root, commonDir: resolve(cwd, commonDir), remotes };
}

export interface WorkingState {
  readonly branch: string | null;
  /** Changed and new files, relative to the repository root, with forward slashes. */
  readonly files: readonly string[];
}

/** What is being worked on in a checkout. Null if `cwd` is not in a repository. */
export async function readWorkingState(
  cwd: string,
  timeout = 10_000,
): Promise<WorkingState | null> {
  let output: string;
  try {
    const args = ['status', '--porcelain=v1', '--branch', '--no-renames', '-z'];
    // Without optional locks, so that polling never gets in the way of the user's own commands.
    output = await runGit(args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
  const [header = '', ...entries] = output.split('\0').filter((line) => line !== '');
  const branch = /^## (?:No commits yet on )?(.+?)(?:\.\.\.\S+.*)?$/.exec(header)?.[1] ?? null;
  return {
    branch: branch === 'HEAD (no branch)' ? null : branch,
    files: entries.map((entry) => entry.slice(3)),
  };
}

/** Hosts that treat repository paths case-insensitively. */
const CASE_INSENSITIVE_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);

/**
 * Reduces the SSH, scp-like and HTTPS forms of a remote to `host/path`, dropping credentials.
 * Returns null for local paths and file URLs, which do not identify a project across machines.
 */
export function normalizeRemote(url: string): string | null {
  const trimmed = url.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
    const defaultPort = { 'ssh:': '22', 'git:': '9418' }[parsed.protocol];
    host = parsed.port && parsed.port !== defaultPort ? parsed.host : parsed.hostname;
    path = parsed.pathname;
  } else {
    // [user@]host:path — a single letter before the colon is a Windows drive.
    const scp = /^(?:[^@/\\]+@)?([^:/\\]{2,}):(?!\/\/)(.+)$/.exec(trimmed);
    if (!scp?.[1] || !scp[2]) return null;
    host = scp[1];
    path = scp[2];
  }
  host = host.toLowerCase();
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (host === '' || path === '') return null;
  return `${host}/${CASE_INSENSITIVE_HOSTS.has(host) ? path.toLowerCase() : path}`;
}
