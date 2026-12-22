import { basename } from 'node:path';
import {
  deterministicId,
  type Project,
  type ProjectIdentityKind,
  type Repository,
} from '@contextmesh/contracts';
import { normalizeRemote, readGitInfo, type GitInfo } from './git.js';
import { canonicalPath, pathKey } from './paths.js';

export interface MappingLookup {
  findProjectMapping(pathKey: string): Project | null;
  /** Supplies the stored form, which the user may have renamed. */
  getProject(id: string): Project | null;
}

export interface ProjectResolution {
  readonly project: Project;
  readonly repository: Repository | null;
}

/**
 * Identifies the project a directory belongs to. In order of precedence:
 *   1. an explicit user mapping,
 *   2. the normalized Git remote, which matches clones in different locations,
 *   3. the Git repository itself (shared by its worktrees),
 *   4. the directory path.
 */
export class ProjectResolver {
  constructor(
    private readonly mappings: MappingLookup,
    private readonly readGit: (cwd: string) => Promise<GitInfo | null> = (cwd) => readGitInfo(cwd),
  ) {}

  async resolve(directory: string): Promise<ProjectResolution> {
    const cwd = canonicalPath(directory);
    const git = await this.readGit(cwd);
    const remoteKey = git ? selectRemote(git.remotes) : null;
    const identified =
      this.mappings.findProjectMapping(pathKey(cwd)) ?? identify(cwd, git, remoteKey);
    const project = this.mappings.getProject(identified.id) ?? identified;
    return {
      project,
      repository: git && {
        id: deterministicId('repository', pathKey(git.root)),
        projectId: project.id,
        rootPath: git.root,
        remoteKey,
      },
    };
  }
}

export function createProject(kind: ProjectIdentityKind, key: string, name: string): Project {
  return {
    id: deterministicId('project', kind, key),
    name,
    identityKind: kind,
    identityKey: key,
  };
}

function identify(cwd: string, git: GitInfo | null, remoteKey: string | null): Project {
  if (git && remoteKey !== null) {
    return createProject('git-remote', remoteKey, basename(remoteKey));
  }
  if (git) return createProject('git-root', pathKey(git.commonDir), basename(git.root));
  return createProject('local-path', pathKey(cwd), basename(cwd) || cwd);
}

/** `origin`, or the only remote. Several remotes without an origin are ambiguous. */
function selectRemote(remotes: ReadonlyMap<string, string>): string | null {
  const url = remotes.get('origin') ?? (remotes.size === 1 ? [...remotes.values()][0] : undefined);
  return url === undefined ? null : normalizeRemote(url);
}
