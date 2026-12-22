import { createHash, randomBytes } from 'node:crypto';

/** Where a team's data lives. The key is meant to be public; the database rules protect the data. */
export interface TeamServer {
  readonly url: string;
  readonly key: string;
}

export interface Invitation {
  readonly server: TeamServer;
  readonly token: string;
}

/**
 * Normalizes the address, or returns null if it is not usable. Plain HTTP would expose the login and
 * all shared content, so it is accepted for this computer only.
 */
export function parseServerUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.origin;
}

/** Publishable keys, and the older `anon` keys. Refuses keys that bypass the database rules. */
export function isPublicKey(key: string): boolean {
  if (/^sb_publishable_[\w-]+$/.test(key)) return true;
  const payload = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(key)?.[1];
  if (payload === undefined) return false;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return (
      typeof claims === 'object' && claims !== null && 'role' in claims && claims.role === 'anon'
    );
  } catch {
    return false;
  }
}

export function createToken(): { readonly token: string; readonly hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: createHash('sha256').update(token).digest('hex') };
}

/** `scheme` is that of the inviting person's IDE, such as `vscode`. Pasting works in any IDE. */
export function formatInvitation(scheme: string, { server, token }: Invitation): string {
  const query = new URLSearchParams({ server: server.url, key: server.key, token });
  return `${scheme}://contextmesh.contextmesh/join?${query.toString()}`;
}

export function parseInvitation(link: string): Invitation | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/contextmesh\.contextmesh\/join\?(.+)$/i.exec(link.trim());
  if (!match?.[1]) return null;
  const query = new URLSearchParams(match[1]);
  const url = parseServerUrl(query.get('server') ?? '');
  const key = query.get('key') ?? '';
  const token = query.get('token') ?? '';
  if (url === null || !isPublicKey(key) || !/^[\w-]{20,100}$/.test(token)) return null;
  return { server: { url, key }, token };
}
