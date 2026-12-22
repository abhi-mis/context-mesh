import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type { AgentEvent } from '@contextmesh/contracts';
import { z } from 'zod';
import { readLines } from './jsonl.js';
import type { EventBatch, RecordIssue, SessionRef } from './types.js';

/** What an adapter made of one line of a transcript. */
export type NormalizedRecord =
  | { readonly kind: 'events'; readonly events: AgentEvent[]; readonly ignored: string[] }
  | { readonly kind: 'title'; readonly title: string }
  | { readonly kind: 'ignored'; readonly nativeType: string }
  | { readonly kind: 'issue'; readonly issue: 'malformed-json' | 'invalid-record' };

export const INVALID_RECORD: NormalizedRecord = { kind: 'issue', issue: 'invalid-record' };

export type RecordNormalizer = (json: unknown, position: number, line: string) => NormalizedRecord;

const EVENTS_PER_BATCH = 500;
const TAIL_BYTES = 1024;

/** `tail` fingerprints the bytes before `offset`, to detect a rewritten transcript. */
const CursorSchema = z.object({
  v: z.literal(1),
  offset: z.number().int().nonnegative(),
  tail: z.string(),
});

/** Incremental reader shared by every agent that keeps an append-only JSONL transcript. */
export async function* readJsonlEvents(
  ref: SessionRef,
  cursor: string | null,
  normalize: RecordNormalizer,
): AsyncGenerator<EventBatch> {
  const file = await open(ref.sourcePath, 'r');
  try {
    const resumeAt = cursor === null ? 0 : await validateCursor(file, cursor);
    let restarted = resumeAt === null;
    let offset = resumeAt ?? 0;
    let events: AgentEvent[] = [];
    let issues: RecordIssue[] = [];
    let ignored: Record<string, number> = {};
    let title: string | null = null;

    const flush = async (): Promise<EventBatch> => {
      const tail = await fingerprint(file, offset);
      const batch: EventBatch = {
        events,
        issues,
        ignored,
        title,
        restarted,
        cursor: JSON.stringify({ v: 1, offset, tail } satisfies z.infer<typeof CursorSchema>),
      };
      events = [];
      issues = [];
      ignored = {};
      title = null;
      restarted = false;
      return batch;
    };
    const ignore = (type: string): void => {
      ignored[type] = (ignored[type] ?? 0) + 1;
    };

    for await (const line of readLines(file, offset)) {
      offset = line.end;
      if (line.text === null) {
        issues.push({ position: line.start, kind: 'oversized-record' });
        continue;
      }
      if (line.text.trim() === '') continue;
      const json = parseJson(line.text);
      const record: NormalizedRecord =
        json === undefined
          ? { kind: 'issue', issue: 'malformed-json' }
          : normalize(json, line.start, line.text);
      switch (record.kind) {
        case 'events':
          events.push(...record.events);
          record.ignored.forEach(ignore);
          break;
        case 'title':
          title = record.title;
          break;
        case 'ignored':
          ignore(record.nativeType);
          break;
        case 'issue':
          issues.push({ position: line.start, kind: record.issue });
          break;
      }
      if (events.length >= EVENTS_PER_BATCH) yield await flush();
    }
    yield await flush();
  } finally {
    await file.close();
  }
}

/** Yields up to `limit` parsed records from the start of a file, skipping malformed ones. */
export async function* readRecords(path: string, limit = Infinity): AsyncGenerator {
  const file = await open(path, 'r');
  try {
    let remaining = limit;
    for await (const line of readLines(file, 0)) {
      if (remaining-- <= 0) return;
      const json = line.text === null ? undefined : parseJson(line.text);
      if (json !== undefined) yield json;
    }
  } finally {
    await file.close();
  }
}

export function ignoreMissing<T>(error: unknown, fallback: T): T {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fallback;
  throw error;
}

/** Undefined, which JSON cannot express, signals malformed input. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Returns the offset to resume from, or null if the source was truncated or rewritten. */
async function validateCursor(file: FileHandle, cursor: string): Promise<number | null> {
  const { offset, tail } = CursorSchema.parse(JSON.parse(cursor));
  const { size } = await file.stat();
  if (offset > size) return null;
  return (await fingerprint(file, offset)) === tail ? offset : null;
}

async function fingerprint(file: FileHandle, offset: number): Promise<string> {
  const length = Math.min(TAIL_BYTES, offset);
  const buffer = Buffer.alloc(length);
  if (length > 0) await file.read(buffer, 0, length, offset - length);
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}
