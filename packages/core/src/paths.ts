import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * One spelling per directory: absolute, with symbolic links and Windows short names resolved.
 * Without this, an IDE and an assistant can see two projects in one folder. A path that does not
 * exist is only made absolute.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/** Comparable form of an absolute path: forward slashes, and lower case on Windows. */
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32';
  const slashed = windows ? path.replaceAll('\\', '/').toLowerCase() : path;
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed;
}

export function isWithin(childKey: string, parentKey: string): boolean {
  return childKey === parentKey || childKey.startsWith(`${parentKey}/`);
}

/** Local data directory; override with CONTEXTMESH_HOME. */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env['CONTEXTMESH_HOME']) return resolve(env['CONTEXTMESH_HOME']);
  switch (process.platform) {
    case 'win32':
      return join(env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'ContextMesh');
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'ContextMesh');
    default: {
      const xdg = env['XDG_DATA_HOME'];
      const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share');
      return join(base, 'contextmesh');
    }
  }
}
