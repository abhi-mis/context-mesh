import {
  SCHEMA_VERSION,
  deterministicId,
  sessionIdFor,
  type AgentEvent,
} from '@contextmesh/contracts';
import { z } from 'zod';
import { INVALID_RECORD, type NormalizedRecord } from '../jsonl-source.js';
import type { SessionRef } from '../types.js';

/**
 * Codex documents that "the transcript format isn't a stable interface". We consume only
 * `item_completed` events, the finished items its own UI shows. The parallel `response_item`
 * records repeat them mixed with injected instructions, so reading both would duplicate text.
 */
export const ADAPTER_VERSION = '1';

const RecordSchema = z.looseObject({
  type: z.string(),
  timestamp: z.string(),
  payload: z.looseObject({ type: z.string().optional() }),
});
const ItemSchema = z.looseObject({ type: z.string(), id: z.string().min(1) });

const MessageSchema = z.looseObject({
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
});
const CommandSchema = z.looseObject({
  command: z.array(z.string()),
  parsed_cmd: z.array(z.looseObject({ path: z.string().nullish() })).optional(),
  aggregated_output: z.string().nullish(),
  exit_code: z.number().nullish(),
});
const FileChangeSchema = z.looseObject({
  changes: z.record(z.string(), z.unknown()),
  status: z.string().optional(),
});

export function normalizeRecord(
  json: unknown,
  position: number,
  ref: SessionRef,
  agentVersion: string | null,
): NormalizedRecord {
  const parsed = RecordSchema.safeParse(json);
  if (!parsed.success) return INVALID_RECORD;
  const { type, payload } = parsed.data;
  if (type !== 'event_msg' || payload.type !== 'item_completed') {
    return { kind: 'ignored', nativeType: payload.type ? `${type}:${payload.type}` : type };
  }
  const item = ItemSchema.safeParse(payload['item']);
  const time = new Date(parsed.data.timestamp);
  if (!item.success || Number.isNaN(time.getTime())) return INVALID_RECORD;
  const nativeType = item.data.type;

  const base = (blockIndex: number) => ({
    schemaVersion: SCHEMA_VERSION as typeof SCHEMA_VERSION,
    id: deterministicId(
      'event',
      ref.agentId,
      ref.nativeSessionId,
      item.data.id,
      String(blockIndex),
    ),
    sessionId: sessionIdFor(ref.agentId, ref.nativeSessionId),
    timestamp: time.toISOString(),
    truncated: false,
    provenance: {
      agentId: ref.agentId,
      agentVersion,
      adapterVersion: ADAPTER_VERSION,
      nativeSessionId: ref.nativeSessionId,
      nativeRecordId: item.data.id,
      sourcePath: ref.sourcePath,
      sourcePosition: position,
      blockIndex,
    },
  });
  const done = (events: AgentEvent[]): NormalizedRecord => ({
    kind: 'events',
    events,
    ignored: [],
  });

  switch (nativeType) {
    case 'UserMessage':
    case 'AgentMessage': {
      const message = MessageSchema.safeParse(item.data);
      if (!message.success) return INVALID_RECORD;
      const text = message.data.content
        .filter((part) => part.type.toLowerCase() === 'text')
        .map((part) => part.text ?? '')
        .join('\n');
      if (text.trim() === '') return done([]);
      return done([
        nativeType === 'UserMessage'
          ? { ...base(0), type: 'message.user', text }
          : { ...base(0), type: 'message.assistant', text, model: null },
      ]);
    }
    case 'CommandExecution': {
      const command = CommandSchema.safeParse(item.data);
      if (!command.success) return INVALID_RECORD;
      const { parsed_cmd = [], aggregated_output, exit_code } = command.data;
      const paths = parsed_cmd.map((c) => c.path).filter((p) => typeof p === 'string');
      return done([
        {
          ...base(0),
          type: 'tool.call',
          toolName: nativeType,
          toolUseId: item.data.id,
          filePaths: [...new Set(paths)],
          text: `${nativeType}\ncommand: ${command.data.command.join(' ')}`,
        },
        {
          ...base(1),
          type: 'tool.result',
          toolUseId: item.data.id,
          isError: (exit_code ?? 0) !== 0,
          text: aggregated_output ?? '',
        },
      ]);
    }
    case 'FileChange': {
      const change = FileChangeSchema.safeParse(item.data);
      if (!change.success) return INVALID_RECORD;
      // Paths only: the diffs are file content, which Git already records.
      const filePaths = Object.keys(change.data.changes);
      return done([
        {
          ...base(0),
          type: 'tool.call',
          toolName: nativeType,
          toolUseId: item.data.id,
          filePaths,
          text: [nativeType, ...filePaths].join('\n'),
        },
        {
          ...base(1),
          type: 'tool.result',
          toolUseId: item.data.id,
          isError: change.data.status === 'failed' || change.data.status === 'declined',
          text: '',
        },
      ]);
    }
    default:
      return { kind: 'ignored', nativeType: `item:${nativeType}` };
  }
}
