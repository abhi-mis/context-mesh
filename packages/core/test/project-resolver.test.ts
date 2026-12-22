import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ProjectResolver,
  createProject,
  isWithin,
  normalizeRemote,
  pathKey,
  readGitInfo,
} from '@contextmesh/core';
import { tempDir } from '../../../tests/support/temp-dir.js';

const noMappings = { findProjectMapping: () => null, getProject: () => null };
const resolver = new ProjectResolver(noMappings);

function repo(path: string, remotes: Record<string, string> = {}): string {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path, stdio: 'pipe' });
  for (const [name, url] of Object.entries(remotes)) {
    const value = url.replaceAll('\\', '\\\\');
    appendFileSync(join(path, '.git', 'config'), `[remote "${name}"]\n\turl = ${value}\n`);
  }
  return path;
}

describe('normalizeRemote', () => {
  it.each([
    'https://github.com/Acme/App.git',
    'https://user:secret@github.com/acme/app/',
    'git@github.com:acme/app.git',
    'ssh://git@github.com:22/acme/app',
  ])('unifies %s', (url) => {
    expect(normalizeRemote(url)).toBe('github.com/acme/app');
  });

  it('keeps case and ports that may be significant', () => {
    expect(normalizeRemote('https://git.corp:8443/Team/App')).toBe('git.corp:8443/Team/App');
  });

  it.each(['/srv/git/app.git', 'C:\\repos\\app', 'C:/repos/app', 'file:///srv/app', '../app', ''])(
    'rejects local remote "%s"',
    (url) => {
      expect(normalizeRemote(url)).toBeNull();
    },
  );
});

// These tests start git processes, which takes seconds on a loaded machine.
describe('ProjectResolver', { timeout: 30_000 }, () => {
  it('fails rather than guessing if git does not answer in time', async () => {
    await expect(readGitInfo(repo(join(tempDir(), 'a')), 1)).rejects.toThrow(/in time/);
  });

  it('gives clones in different locations the same project', async () => {
    const dir = tempDir();
    const a = await resolver.resolve(repo(join(dir, 'a'), { origin: 'git@github.com:o/app.git' }));
    const b = await resolver.resolve(repo(join(dir, 'b'), { origin: 'https://github.com/o/app' }));
    expect(a.project).toEqual(b.project);
    expect(a.project).toMatchObject({ identityKind: 'git-remote', name: 'app' });
    expect(a.repository?.id).not.toBe(b.repository?.id);
  });

  it('falls back to the repository without a usable or unambiguous remote', async () => {
    const dir = tempDir();
    const plain = repo(join(dir, 'plain'));
    mkdirSync(join(plain, 'src'));
    const root = await resolver.resolve(plain);
    expect(root.project.identityKind).toBe('git-root');
    expect((await resolver.resolve(join(plain, 'src'))).project).toEqual(root.project);
    const two = repo(join(dir, 'two'), { x: 'https://h.io/a/b', y: 'https://h.io/c/d' });
    expect((await resolver.resolve(two)).project.identityKind).toBe('git-root');
  });

  it('falls back to the path without Git, even if the directory is gone', async () => {
    const missing = join(tempDir(), 'missing');
    const { project, repository } = await resolver.resolve(missing);
    expect(project).toMatchObject({ identityKind: 'local-path', name: 'missing' });
    expect(repository).toBeNull();
  });

  it('treats a linked directory as the directory it points to', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'), 'junction');
    const [real, link] = await Promise.all([
      resolver.resolve(join(dir, 'real')),
      resolver.resolve(join(dir, 'link')),
    ]);
    expect(link.project).toEqual(real.project);
  });

  it('prefers an explicit mapping over the remote', async () => {
    const mapped = createProject('mapping', 'suite', 'Suite');
    const path = repo(join(tempDir(), 'a'), { origin: 'git@github.com:o/app.git' });
    const result = await new ProjectResolver({
      findProjectMapping: () => mapped,
      getProject: () => null,
    }).resolve(path);
    expect(result.project).toEqual(mapped);
    expect(result.repository).toMatchObject({
      projectId: mapped.id,
      remoteKey: 'github.com/o/app',
    });
  });
});

describe('path keys', () => {
  it('compares by segment, case-insensitively on Windows only', () => {
    expect(pathKey('C:\\Work\\App\\', 'win32')).toBe('c:/work/app');
    expect(pathKey('/Work/App/', 'linux')).toBe('/Work/App');
    expect(isWithin('/a/b', '/a')).toBe(true);
    expect(isWithin('/ab', '/a')).toBe(false);
  });
});
