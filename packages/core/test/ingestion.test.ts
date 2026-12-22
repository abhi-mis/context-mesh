import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ClaudeCodeAdapter } from '@contextmesh/adapters';
import {
  IngestionEngine,
  ProjectResolver,
  createProject,
  pathKey,
  type IngestionPolicy,
} from '@contextmesh/core';
import { Redactor } from '@contextmesh/security';
import { ContextStore } from '@contextmesh/storage';
import { ClaudeFixture, SESSION_A, SESSION_B } from '../../../tests/support/claude-fixture.js';
import { tempDir } from '../../../tests/support/temp-dir.js';

function setup(policy: Partial<IngestionPolicy> = {}) {
  const dir = tempDir();
  const configDir = join(dir, 'claude');
  const store = new ContextStore(':memory:');
  onTestFinished(() => {
    store.close();
  });
  const adapter = new ClaudeCodeAdapter({ configDir, readVersion: () => Promise.resolve(null) });
  const engine = new IngestionEngine(store, new ProjectResolver(store), new Redactor(), policy);
  const session = (name: string, id = SESSION_A): ClaudeFixture => {
    const cwd = join(dir, name);
    mkdirSync(cwd, { recursive: true });
    return new ClaudeFixture(configDir, cwd, id);
  };
  const ingest = async (fixture: ClaudeFixture, authorizedPath?: string) => {
    const [ref] = await adapter.discoverSessions({ kind: 'project', path: fixture.cwd });
    if (!ref) throw new Error('session not discovered');
    return engine.ingest(adapter, ref, authorizedPath === undefined ? {} : { authorizedPath });
  };
  return { dir, store, session, ingest, engine, adapter };
}

describe('IngestionEngine', () => {
  it('imports, then ingests only what was appended, without duplicates', async () => {
    const { store, session, ingest } = setup();
    const fixture = session('app').user('one').assistant('two');
    fixture.record({ type: 'ai-title', aiTitle: 'My title' });
    expect(await ingest(fixture)).toMatchObject({ inserted: 2, duplicates: 0, restarted: false });
    expect(await ingest(fixture)).toMatchObject({ inserted: 0, duplicates: 0 });

    fixture.user('three');
    const { session: stored } = await ingest(fixture);
    expect(stored).toMatchObject({
      title: 'My title',
      startedAt: '2026-01-01T00:00:01.000Z',
      updatedAt: '2026-01-01T00:00:03.000Z',
      ownership: { visibility: 'private' },
    });
    expect(store.getConversation(stored.id).map((m) => m.text)).toEqual(['one', 'two', 'three']);
  });

  it('deduplicates when a rewritten source is read again', async () => {
    const { store, session, ingest } = setup();
    const fixture = session('app').user('one').user('two');
    const { session: stored } = await ingest(fixture);
    store.commitBatch(stored, [], {
      sourcePath: fixture.file,
      cursor: JSON.stringify({ v: 1, offset: 5, tail: 'mismatch' }),
    });
    expect(await ingest(fixture)).toMatchObject({ inserted: 0, duplicates: 2, restarted: true });
  });

  it('redacts everything it stores and omits tool output by default', async () => {
    const { store, session, ingest } = setup();
    const secret = 'hunter2hunter2';
    const fixture = session('app')
      .user(`DB_PASSWORD=${secret}`)
      .assistant([
        { type: 'text', text: `Authorization: Bearer ${secret}` },
        { type: 'tool_use', id: 't', name: 'Bash', input: { command: `x --token ${secret}` } },
      ])
      .user([{ type: 'tool_result', tool_use_id: 't', content: 'raw output' }])
      .record({ type: 'ai-title', aiTitle: `password="${secret}"` });
    const report = await ingest(fixture);
    const events = store.getSessionEvents(report.session.id);
    expect(events).toHaveLength(4);
    expect(JSON.stringify([events, report])).not.toContain(secret);
    expect(events[3]).toMatchObject({ type: 'tool.result', text: '', truncated: true });
    expect(store.stats().redactions).toBe(4);
  });

  it('redacts tool output before truncating it', async () => {
    const { store, session, ingest } = setup({ storeToolOutput: true, maxToolTextLength: 20 });
    const fixture = session('app').user([
      { type: 'tool_result', tool_use_id: 't', content: `API_KEY=${'s3cr3t'.repeat(10)}` },
    ]);
    const { session: stored } = await ingest(fixture);
    expect(store.getSessionEvents(stored.id)[0]).toMatchObject({
      text: 'API_KEY=[REDACTED:se',
      truncated: true,
    });
  });

  it('counts malformed records without storing their content', async () => {
    const { store, session, ingest } = setup();
    const report = await ingest(session('app').user('ok').raw('{"password":"leaky\n').user('ok2'));
    expect(report).toMatchObject({ inserted: 2, issues: [{ kind: 'malformed-json' }] });
    expect(JSON.stringify(report)).not.toContain('leaky');
    expect(store.stats().malformed).toBe(1);
  });

  it('refuses sessions recorded outside the authorized directory', async () => {
    const { dir, store, session, ingest } = setup();
    // "a-b" and "a.b" share one encoded directory name.
    const fixture = session('a-b').user('private');
    await expect(ingest(fixture, join(dir, 'a.b'))).rejects.toThrow(/not recorded in/);
    expect(store.stats()).toMatchObject({ sessions: 0, events: 0, projects: 0 });
    expect((await ingest(fixture, join(dir, 'a-b'))).inserted).toBe(1);
  });

  it('syncs only imported sessions, and survives one that fails', async () => {
    const { store, session, ingest, engine, adapter } = setup();
    const a = session('a').user('one');
    session('b', SESSION_B).user('never imported');
    const { session: stored } = await ingest(a);
    expect((await engine.syncImported([adapter])).reports).toMatchObject([{ inserted: 0 }]);
    expect(store.stats().runs, 'idle polls are not recorded').toBe(1);
    a.user('two');
    expect((await engine.syncImported([adapter])).reports).toMatchObject([{ inserted: 1 }]);
    expect(store.stats()).toMatchObject({ sessions: 1, events: 2 });

    store.commitBatch(stored, [], { sourcePath: a.file, cursor: 'corrupt' });
    const { reports, failures } = await engine.syncImported([adapter]);
    expect(reports).toEqual([]);
    expect(failures).toMatchObject([{ nativeSessionId: SESSION_A }]);
  });

  it('does not bring back a conversation that is deleted while it is read', async () => {
    const { store, session, ingest, engine, adapter } = setup();
    const fixture = session('app').user('one');
    const { session: stored } = await ingest(fixture);
    fixture.user('two');
    const [ref] = await adapter.discoverSessions({ kind: 'project', path: fixture.cwd });
    if (!ref) throw new Error('session not discovered');
    const read = adapter.readEvents.bind(adapter);
    adapter.readEvents = async function* (...args) {
      for await (const batch of read(...args)) {
        store.deleteSession(stored.id);
        yield batch;
      }
    };
    expect(await engine.ingest(adapter, ref)).toMatchObject({ inserted: 0 });
    expect(store.getSession(stored.id)).toBeNull();
  });

  it('rejects sessions without a conversation', async () => {
    const { session, ingest } = setup();
    await expect(ingest(session('app').record({ type: 'x' }))).rejects.toThrow(/no conversation/);
  });

  it('isolates projects, and moves a session only through an explicit mapping', async () => {
    const { store, session, ingest } = setup();
    const a = session('a').user('needle in a');
    const first = await ingest(a);
    const second = await ingest(session('b', SESSION_B).user('needle in b'));
    expect(store.search(first.project.id, 'needle').map((h) => h.event.text)).toEqual([
      'needle in a',
    ]);

    store.setProjectMapping(pathKey(a.cwd), createProject('mapping', 'suite', 'Suite'));
    const moved = await ingest(a);
    expect(moved.project.name).toBe('Suite');
    expect(store.search(moved.project.id, 'needle')).toHaveLength(1);
    expect(store.search(first.project.id, 'needle')).toEqual([]);
    expect(store.search(second.project.id, 'needle')).toHaveLength(1);
  });
});
