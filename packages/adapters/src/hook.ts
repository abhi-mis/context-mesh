import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { AgentAdapter, HookSession, SessionRef } from './types.js';

const SnakeCaseHookSchema = z.looseObject({
  session_id: z.string().min(1),
  transcript_path: z.string().min(1),
});

/** Claude Code and Codex document the same common hook fields. */
export function parseSnakeCaseHook(input: unknown): HookSession {
  const { session_id, transcript_path } = SnakeCaseHookSchema.parse(input);
  return { nativeSessionId: session_id, transcriptPath: transcript_path };
}

/**
 * Finds the session a hook payload refers to. Only a transcript that discovery itself finds is
 * accepted, so a forged payload cannot make us read arbitrary files. Null if there is none.
 */
export async function sessionFromHook(
  adapter: AgentAdapter,
  input: unknown,
): Promise<SessionRef | null> {
  const { nativeSessionId, transcriptPath } = adapter.parseHook(input);
  const path = comparable(transcriptPath.replace(/^~(?=[/\\])/, () => homedir()));
  const refs = await adapter.discoverSessions({ kind: 'all' });
  return (
    refs.find(
      (ref) => ref.nativeSessionId === nativeSessionId && comparable(ref.sourcePath) === path,
    ) ?? null
  );
}

function comparable(path: string): string {
  const absolute = resolve(join(path));
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
