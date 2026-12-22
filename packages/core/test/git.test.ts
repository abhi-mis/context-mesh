import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findGit } from '../src/find-git.js';
import { tempDir } from '../../../tests/support/temp-dir.js';

const name = process.platform === 'win32' ? 'git.exe' : 'git';
function plant(directory: string): string {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name);
  writeFileSync(file, '');
  chmodSync(file, 0o755);
  return file;
}

describe('findGit', () => {
  it('finds the installed Git by its full path', () => {
    const git = findGit();
    expect(git !== null && isAbsolute(git)).toBe(true);
  });

  it('never uses the working directory or relative entries of PATH', () => {
    const repository = tempDir();
    plant(repository);
    plant(join(repository, 'bin'));
    const before = process.cwd();
    process.chdir(repository);
    try {
      expect(findGit(['', '.', 'bin', join('.', 'bin')].join(delimiter))).toBeNull();
      const installed = plant(join(tempDir(), 'installed'));
      expect(findGit(['.', join(installed, '..')].join(delimiter))).toBe(installed);
    } finally {
      process.chdir(before);
    }
  });
});
