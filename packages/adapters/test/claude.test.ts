import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClaudeCodeAdapter,
  matchesProjectDir,
  readLines,
  sessionFromHook,
  type EventBatch,
  type SessionRef,
} from '@contextmesh/adapters';
import { ClaudeFixture, SESSION_A, SESSION_B } from '../../../tests/support/claude-fixture.js';
import { tempDir } from '../../../tests/support/temp-dir.js';

const CWD = '/work/app';

function setup() {
  const configDir = tempDir();
  const adapter = new ClaudeCodeAdapter({ configDir, readVersion: () => Promise.resolve(null) });
  const fixture = new ClaudeFixture(configDir, CWD, SESSION_A);
  const ref = (): SessionRef => ({
    agentId: 'claude-code',
    nativeSessionId: SESSION_A,
    workspaceKnown: true,
    sourcePath: fixture.file,
    sizeBytes: statSync(fixture.file).size,
    modifiedAt: '2026-01-01T00:00:00.000Z',
  });
  const read = async (cursor: string | null = null): Promise<EventBatch[]> => {
    const batches: EventBatch[] = [];
    for await (const batch of adapter.readEvents(ref(), cursor)) batches.push(batch);
    return batches;
  };
  const readOne = async (cursor: string | null = null): Promise<EventBatch> => {
    const [batch, ...rest] = await read(cursor);
    expect(rest).toEqual([]);
    if (!batch) throw new Error('expected a batch');
    return batch;
  };
  return { configDir, adapter, fixture, ref, read, readOne };
}

describe('detection and discovery', () => {
  it('reports absent installations as not detected', async () => {
    const adapter = new ClaudeCodeAdapter({
      configDir: join(tempDir(), 'none'),
      readVersion: () => Promise.resolve(null),
    });
    expect(await adapter.detect()).toMatchObject({ detected: false, version: null, dataDir: null });
    expect(await adapter.discoverSessions({ kind: 'all' })).toEqual([]);
  });

  it('limits discovery to the requested project and ignores other files', async () => {
    const { configDir, adapter, fixture } = setup();
    fixture.user('hi');
    new ClaudeFixture(configDir, '/work/other', SESSION_B).user('private');
    writeFileSync(join(fixture.file, '..', 'notes.jsonl'), '');
    mkdirSync(join(fixture.file, '..', SESSION_A, 'subagents'), { recursive: true });
    const ids = async (scope: Parameters<typeof adapter.discoverSessions>[0]) =>
      (await adapter.discoverSessions(scope)).map((r) => r.nativeSessionId).sort();
    expect(await ids({ kind: 'project', path: CWD })).toEqual([SESSION_A]);
    expect(await ids({ kind: 'all' })).toEqual([SESSION_A, SESSION_B]);
  });

  it('matches encoded directory names, including drive-letter case and truncation', () => {
    expect(matchesProjectDir('c--Users-me-My-App', 'C:\\Users\\me\\My App', 'win32')).toBe(true);
    expect(matchesProjectDir('-home-me-App', '/home/me/app', 'linux')).toBe(false);
    const long = `/${'x'.repeat(300)}`;
    expect(matchesProjectDir(`-${'x'.repeat(199)}-hash`, long, 'linux')).toBe(true);
  });
});

describe('normalization', () => {
  it('maps messages and tools to events with provenance', async () => {
    const { fixture, readOne } = setup();
    fixture
      .user('Fix the bug')
      .assistant([
        { type: 'thinking', thinking: 'private reasoning', signature: 's' },
        { type: 'text', text: 'On it' },
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/a.ts', n: 1 } },
      ])
      .user([
        {
          type: 'tool_result',
          tool_use_id: 't1',
          content: [{ type: 'text', text: 'done' }, { type: 'image' }],
        },
      ]);
    const { events, ignored, issues } = await readOne();
    expect(issues).toEqual([]);
    expect(ignored).toEqual({ 'assistant:thinking': 1 });
    expect(JSON.stringify(events)).not.toContain('private reasoning');
    expect(events).toMatchObject([
      { type: 'message.user', text: 'Fix the bug', timestamp: '2026-01-01T00:00:01.000Z' },
      { type: 'message.assistant', text: 'On it', model: 'claude-test' },
      {
        type: 'tool.call',
        toolName: 'Edit',
        filePaths: ['/a.ts'],
        text: 'Edit\nfile_path: /a.ts\nn: 1',
        provenance: { agentVersion: '2.1.197', nativeRecordId: `${SESSION_A}-r2`, blockIndex: 2 },
      },
      { type: 'tool.result', toolUseId: 't1', isError: false, text: 'done' },
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(4);
  });

  it('reports bad records by position and keeps going', async () => {
    const { fixture, readOne } = setup();
    fixture
      .user('first')
      .raw('{"type":"user", broken\n')
      .raw('null\n\n')
      .record({ type: 'user', uuid: 'no-timestamp', message: { content: 'x' } })
      .user([{ type: 'text' }])
      .record({ type: 'some-future-record', secret: 1 })
      .user('last');
    const { events, issues, ignored } = await readOne();
    expect(events.map((e) => e.text)).toEqual(['first', 'last']);
    expect(issues.map((i) => i.kind)).toEqual([
      'malformed-json',
      'invalid-record',
      'invalid-record',
      'invalid-record',
    ]);
    expect(ignored).toEqual({ 'some-future-record': 1 });
  });

  it('skips injected and sidechain records and picks up titles', async () => {
    const { fixture, readOne } = setup();
    fixture
      .user('injected', { isMeta: true })
      .user('summary', { isCompactSummary: true })
      .assistant('subagent', { isSidechain: true })
      .record({ type: 'ai-title', aiTitle: 'Old', sessionId: SESSION_A })
      .record({ type: 'ai-title', aiTitle: 'New', sessionId: SESSION_A });
    expect(await readOne()).toMatchObject({ events: [], title: 'New', issues: [] });
  });

  it('reads the header from the first record that has a cwd', async () => {
    const { adapter, fixture, ref } = setup();
    fixture.raw('garbage\n').record({ type: 'queue-operation' });
    expect(await adapter.readHeader(ref())).toBeNull();
    fixture.user('hi');
    expect(await adapter.readHeader(ref())).toEqual({
      cwd: CWD,
      gitBranch: 'main',
      agentVersion: '2.1.197',
    });
  });
});

describe('incremental reading', () => {
  it('returns only appended records, and waits for incomplete lines', async () => {
    const { fixture, readOne } = setup();
    fixture.user('one');
    const first = await readOne();
    expect((await readOne(first.cursor)).events).toEqual([]);

    const line = JSON.stringify({
      type: 'user',
      uuid: 'late',
      timestamp: '2026-01-02T00:00:00Z',
      message: { content: 'zwei ü' },
    });
    fixture.raw(line.slice(0, 40));
    const partial = await readOne(first.cursor);
    expect(partial).toMatchObject({ events: [], issues: [], restarted: false });
    fixture.raw(`${line.slice(40)}\n`);
    expect((await readOne(partial.cursor)).events.map((e) => e.text)).toEqual(['zwei ü']);
  });

  it.each([
    ['truncated', ''],
    ['rewritten', 'x'.repeat(5000) + '\n'],
  ])('restarts when the source was %s, with stable ids', async (_name, prefix) => {
    const { fixture, readOne } = setup();
    fixture.user('one').user('two');
    const before = await readOne();
    const { uuid, timestamp } = { uuid: `${SESSION_A}-r1`, timestamp: '2026-01-01T00:00:01Z' };
    writeFileSync(
      fixture.file,
      `${prefix}${JSON.stringify({ type: 'user', uuid, timestamp, message: { content: 'one' } })}\n`,
    );
    const after = await readOne(before.cursor);
    expect(after.restarted).toBe(true);
    expect(after.events.map((e) => e.id)).toEqual([before.events[0]?.id]);
  });

  it('splits large sessions into resumable batches', async () => {
    const { fixture, read } = setup();
    fixture.users(1200);
    const batches = await read();
    expect(batches.map((b) => b.events.length)).toEqual([500, 500, 200]);
    const resumed = await read(batches[0]?.cursor);
    expect(resumed.flatMap((b) => b.events)).toHaveLength(700);
  });

  it('keeps byte offsets correct across chunks and skips oversized lines', async () => {
    const path = join(tempDir(), 'x');
    const long = 'é'.repeat(300_000);
    writeFileSync(path, `${long}\nshort\n${'y'.repeat(700_000)}\nend\npartial`);
    const file = await open(path);
    const lines = [];
    for await (const line of readLines(file, 0, 650_000)) lines.push(line);
    await file.close();
    expect(lines.map((l) => l.text)).toEqual([long, 'short', null, 'end']);
    expect(lines[1]).toMatchObject({ start: 600_001, end: 600_007 });
  });
});

describe('sessionFromHook', () => {
  it('accepts only transcripts that discovery finds itself', async () => {
    const { adapter, configDir, fixture } = setup();
    fixture.user('hi');
    const call = (session_id: string, transcript_path: string) =>
      sessionFromHook(adapter, { session_id, transcript_path });
    expect(await call(SESSION_A, fixture.file)).toMatchObject({ sourcePath: fixture.file });
    expect(await call(SESSION_A, join(configDir, `${SESSION_A}.jsonl`))).toBeNull();
    expect(await call(SESSION_A, join(tempDir(), `${SESSION_A}.jsonl`))).toBeNull();
    expect(await call(SESSION_B, fixture.file)).toBeNull();
    await expect(sessionFromHook(adapter, {})).rejects.toThrow();
  });
});
