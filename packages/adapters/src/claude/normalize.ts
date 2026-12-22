import {
  SCHEMA_VERSION,
  deterministicId,
  sessionIdFor,
  type AgentEvent,
} from '@contextmesh/contracts';
import { INVALID_RECORD as INVALID, type NormalizedRecord } from '../jsonl-source.js';
import { renderToolInput } from '../render.js';
import type { SessionRef } from '../types.js';
import {
  AiTitleSchema,
  ConversationRecordSchema,
  CustomTitleSchema,
  RecordTypeSchema,
  TextBlockSchema,
  ToolResultBlockSchema,
  ToolUseBlockSchema,
  type ConversationRecord,
} from './records.js';

export const ADAPTER_VERSION = '1';

const FILE_PATH_KEYS = ['file_path', 'path', 'notebook_path'];

export function normalizeRecord(
  json: unknown,
  position: number,
  ref: SessionRef,
): NormalizedRecord {
  const typed = RecordTypeSchema.safeParse(json);
  if (!typed.success) return INVALID;

  switch (typed.data.type) {
    case 'user':
    case 'assistant': {
      const record = ConversationRecordSchema.safeParse(json);
      return record.success ? normalizeConversation(record.data, position, ref) : INVALID;
    }
    case 'ai-title': {
      const title = AiTitleSchema.safeParse(json);
      return title.success ? { kind: 'title', title: title.data.aiTitle } : INVALID;
    }
    case 'custom-title': {
      const title = CustomTitleSchema.safeParse(json);
      return title.success ? { kind: 'title', title: title.data.customTitle } : INVALID;
    }
    default:
      return { kind: 'ignored', nativeType: typed.data.type };
  }
}

function normalizeConversation(
  record: ConversationRecord,
  position: number,
  ref: SessionRef,
): NormalizedRecord {
  // Text injected by the harness rather than written by the user or the model.
  if (record.isMeta) return { kind: 'ignored', nativeType: `${record.type}:meta` };
  if (record.isCompactSummary) return { kind: 'ignored', nativeType: 'user:compact-summary' };
  if (record.isSidechain) return { kind: 'ignored', nativeType: `${record.type}:sidechain` };

  const content = record.message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const events: AgentEvent[] = [];
  const ignored: string[] = [];

  for (const [blockIndex, block] of blocks.entries()) {
    const base = {
      schemaVersion: SCHEMA_VERSION as typeof SCHEMA_VERSION,
      id: deterministicId(
        'event',
        ref.agentId,
        ref.nativeSessionId,
        record.uuid,
        String(blockIndex),
      ),
      sessionId: sessionIdFor(ref.agentId, ref.nativeSessionId),
      timestamp: record.timestamp,
      truncated: false,
      provenance: {
        agentId: ref.agentId,
        agentVersion: record.version ?? null,
        adapterVersion: ADAPTER_VERSION,
        nativeSessionId: ref.nativeSessionId,
        nativeRecordId: record.uuid,
        sourcePath: ref.sourcePath,
        sourcePosition: position,
        blockIndex,
      },
    };

    if (block.type === 'text') {
      const parsed = TextBlockSchema.safeParse(block);
      if (!parsed.success) return INVALID;
      const { text } = parsed.data;
      if (text.trim() === '') continue;
      events.push(
        record.type === 'user'
          ? { ...base, type: 'message.user', text }
          : { ...base, type: 'message.assistant', text, model: record.message.model ?? null },
      );
    } else if (block.type === 'tool_use' && record.type === 'assistant') {
      const parsed = ToolUseBlockSchema.safeParse(block);
      if (!parsed.success) return INVALID;
      const { id, name, input } = parsed.data;
      events.push({
        ...base,
        type: 'tool.call',
        toolName: name,
        toolUseId: id,
        filePaths: FILE_PATH_KEYS.map((key) => input[key]).filter((v) => typeof v === 'string'),
        text: renderToolInput(name, input),
      });
    } else if (block.type === 'tool_result' && record.type === 'user') {
      const parsed = ToolResultBlockSchema.safeParse(block);
      if (!parsed.success) return INVALID;
      events.push({
        ...base,
        type: 'tool.result',
        toolUseId: parsed.data.tool_use_id,
        isError: parsed.data.is_error ?? false,
        text: renderToolResult(parsed.data.content),
      });
    } else {
      // Includes `thinking`: private model reasoning is deliberately not captured.
      ignored.push(`${record.type}:${block.type}`);
    }
  }
  return { kind: 'events', events, ignored };
}

function renderToolResult(content: string | { type: string }[] | undefined): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  return content
    .flatMap((block) => {
      const parsed = TextBlockSchema.safeParse(block);
      return block.type === 'text' && parsed.success ? [parsed.data.text] : [];
    })
    .join('\n');
}
