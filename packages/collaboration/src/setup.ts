import { parseServerUrl, type TeamServer } from './invitation.js';

/** What still has to be done before people can sign in to a team server. */
export interface ServerCheck {
  /** Null if the address and key are right. */
  readonly problem: 'unreachable' | 'not-supabase' | 'wrong-key' | null;
  /** Whether the database script was run. */
  readonly database: boolean;
  /** Whether signing in with GitHub is turned on. */
  readonly github: boolean;
}

const TIMEOUT_MS = 15_000;

/** The id of a project hosted by Supabase, which its dashboard pages need. */
export function projectRef(url: string): string | null {
  return /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(url)?.[1] ?? null;
}

/** Accepts what people have at hand: the project URL, the address of its dashboard, or its id. */
export function parseProjectAddress(input: string): string | null {
  const text = input.trim();
  const ref =
    /^(?:https:\/\/)?(?:www\.)?supabase\.com\/dashboard\/project\/([a-z0-9]{20})(?:[/?#]|$)/.exec(
      text,
    )?.[1] ?? /^([a-z0-9]{20})$/.exec(text)?.[1];
  if (ref !== undefined) return `https://${ref}.supabase.co`;
  return parseServerUrl(text) ?? (text.includes('://') ? null : parseServerUrl(`https://${text}`));
}

/** Asks without signing in, and changes nothing. */
export async function checkServer(
  server: TeamServer,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<ServerCheck> {
  const ask = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${server.url}${path}`, {
      ...init,
      headers: { apikey: server.key, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not from Supabase.
    }
    return { status: response.status, body };
  };
  const failed = (problem: ServerCheck['problem']): ServerCheck => ({
    problem,
    database: false,
    github: false,
  });
  try {
    const [settings, call] = await Promise.all([
      ask('/auth/v1/settings'),
      // Refused without a login. If it does not exist, the answer is another one.
      ask('/rest/v1/rpc/list_workspaces', { method: 'POST', body: '{}' }),
    ]);
    if (settings.status === 401 && isObject(settings.body)) return failed('wrong-key');
    const external = isObject(settings.body) ? settings.body['external'] : undefined;
    if (!isObject(external)) return failed('not-supabase');
    return {
      problem: null,
      github: external['github'] === true,
      database: isObject(call.body) && call.body['code'] === '42501',
    };
  } catch {
    return failed('unreachable');
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
