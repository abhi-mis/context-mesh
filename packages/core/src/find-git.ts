import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * Finds Git in the absolute directories of PATH. Windows would look in the working directory first,
 * which is the repository: cloning one that contains a `git.exe` must not be enough to run it.
 */
export function findGit(path = process.env['PATH'] ?? ''): string | null {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const entry of path.split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    const file = join(directory, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not here.
    }
  }
  return null;
}
