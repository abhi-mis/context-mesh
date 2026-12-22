import { createHash } from 'node:crypto';
import {
  SCHEMA_VERSION,
  deterministicId,
  sessionIdFor,
  type AgentEvent,
} from '@contextmesh/contracts';
import { z } from 'zod';
import { INVALID_RECORD, type NormalizedRecord } from '../jsonl-source.js';
import { renderToolInput } from '../render.js';
import type { SessionRef } from '../types.js';

export const ADAPTER_VERSION = '1';

/** The location of the transcript is documented; its schema is not. Observed in 2026. */
export const StepSchema = z.looseObject({
  step_index: z.number().int().nonnegative(),
  source: z.string(),
  type: z.string(),
  status: z.string(),
  created_at: z.string(),
  content: z.string().optional(),
  model: z.string().optional(),
  tool_calls: z
    .array(z.looseObject({ name: z.string(), args: z.record(z.string(), z.unknown()).nullish() }))
    .optional(),
  truncated_fields: z.array(z.string()).optional(),
});

const PATH_KEYS = ['Cwd', 'AbsolutePath', 'TargetFile', 'DirectoryPath', 'SearchPath', 'Path'];

export function normalizeRecord(
  json: unknown,
  position: number,
  line: string,
  ref: SessionRef,
): NormalizedRecord {
  const parsed = StepSchema.safeParse(json);
  if (!parsed.success) return INVALID_RECORD;
  const step = parsed.data;
  const time = new Date(step.created_at);
  if (Number.isNaN(time.getTime())) return INVALID_RECORD;

  // Step indexes can repeat with different content, so the record itself is part of its id.
  const digest = createHash('sha256').update(line).digest('hex').slice(0, 16);
  const nativeRecordId = `${step.step_index}-${digest}`;
  const base = (blockIndex: number) => ({
    schemaVersion: SCHEMA_VERSION as typeof SCHEMA_VERSION,
    id: deterministicId(
      'event',
      ref.agentId,
      ref.nativeSessionId,
      nativeRecordId,
      String(blockIndex),
    ),
    sessionId: sessionIdFor(ref.agentId, ref.nativeSessionId),
    timestamp: time.toISOString(),
    truncated: step.truncated_fields?.includes('content') ?? false,
    provenance: {
      agentId: ref.agentId,
      agentVersion: null,
      adapterVersion: ADAPTER_VERSION,
      nativeSessionId: ref.nativeSessionId,
      nativeRecordId,
      sourcePath: ref.sourcePath,
      sourcePosition: position,
      blockIndex,
    },
  });
  const content = step.content ?? '';

  if (step.type === 'USER_INPUT') {
    const text = userRequest(content);
    return {
      kind: 'events',
      events: text === '' ? [] : [{ ...base(0), type: 'message.user', text }],
      ignored: [],
    };
  }
  if (step.type === 'PLANNER_RESPONSE') {
    const events: AgentEvent[] = [];
    if (content.trim() !== '') {
      events.push({
        ...base(0),
        type: 'message.assistant',
        text: content,
        model: step.model ?? null,
      });
    }
    for (const [index, call] of (step.tool_calls ?? []).entries()) {
      const input = decodeArguments(call.args);
      events.push({
        ...base(index + 1),
        truncated: step.truncated_fields?.includes('tool_calls') ?? false,
        type: 'tool.call',
        toolName: call.name,
        toolUseId: `${nativeRecordId}-${index}`,
        filePaths: filePathsOf(input),
        text: renderToolInput(call.name, input),
      });
    }
    return { kind: 'events', events, ignored: [] };
  }
  if (step.source === 'SYSTEM' || step.status === 'RUNNING') {
    return { kind: 'ignored', nativeType: `${step.source}:${step.type}:${step.status}` };
  }
  // Every other step is the outcome of a tool. The transcript does not link it to its call.
  return {
    kind: 'events',
    events: [
      {
        ...base(0),
        type: 'tool.result',
        toolUseId: nativeRecordId,
        isError: step.status === 'ERROR',
        text: content,
      },
    ],
    ignored: [],
  };
}

/** Drops the metadata blocks Antigravity appends to what the user typed. */
function userRequest(content: string): string {
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  return (request?.[1] ?? content).trim();
}

/** Some versions store each argument as a JSON document, so strings carry quotes. */
export function decodeArguments(
  args: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args ?? {}).map(([key, value]) => {
      if (typeof value !== 'string' || !/^".*"$/s.test(value)) return [key, value];
      try {
        return [key, JSON.parse(value) as unknown];
      } catch {
        return [key, value];
      }
    }),
  );
}

export function filePathsOf(input: Record<string, unknown>): string[] {
  return PATH_KEYS.map((key) => input[key]).filter(
    (value) => typeof value === 'string' && value !== '',
  ) as string[];
}
