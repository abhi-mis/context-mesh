import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '@contextmesh/adapters';
import { CodexFixture } from '../../../tests/support/agent-fixtures.js';
import { SESSION_A, SESSION_B } from '../../../tests/support/claude-fixture.js';
import { tempDir } from '../../../tests/support/temp-dir.js';

const SESSION_C = 'cccccccc-0000-4000-8000-000000000003';

function setup() {
  const homeDir = tempDir();
  const adapter = new CodexAdapter({ homeDir, readVersion: () => Promise.resolve('0.163.0') });
  return { homeDir, adapter, app: join(homeDir, 'work', 'app') };
}

describe('CodexAdapter', () => {
  it('discovers sessions of a directory and its children, without subagents', async () => {
    const { homeDir, adapter, app } = setup();
    new CodexFixture(homeDir, join(app, 'web'), SESSION_A);
    new CodexFixture(homeDir, `${app}-other`, SESSION_B);
    new CodexFixture(homeDir, app, SESSION_C, { source: { subagent: {} } });
    const project = await adapter.discoverSessions({ kind: 'project', path: app });
    expect(project.map((r) => r.nativeSessionId)).toEqual([SESSION_A]);
    expect(await adapter.discoverSessions({ kind: 'all' })).toHaveLength(2);
    expect(await adapter.detect()).toMatchObject({ detected: true, version: '0.163.0' });
  });

  it('normalizes finished items and resumes from a cursor', async () => {
    const { homeDir, adapter, app } = setup();
    const fixture = new CodexFixture(homeDir, app, SESSION_A)
      .record({
        timestamp: '2026-01-01T00:00:00Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ text: 'injected context' }] },
      })
      .user('Fix it')
      .item({
        type: 'CommandExecution',
        command: ['bash', '-lc', 'cat a.ts'],
        parsed_cmd: [{ type: 'read', path: 'a.ts' }],
        aggregated_output: 'boom',
        exit_code: 1,
      })
      .item({ type: 'FileChange', status: 'completed', changes: { '/w/a.ts': { diff: 'body' } } })
      .item({ type: 'Reasoning', summary_text: ['private'] })
      .assistant('Fixed')
      .item({ type: 'UserMessage' });
    const [ref] = await adapter.discoverSessions({ kind: 'all' });
    if (!ref) throw new Error('not discovered');
    expect(await adapter.readHeader(ref)).toEqual({
      cwd: app,
      gitBranch: 'main',
      agentVersion: '0.163.0',
    });
    const read = async (cursor: string | null) => {
      for await (const batch of adapter.readEvents(ref, cursor)) return batch;
      throw new Error('no batch');
    };
    const batch = await read(null);
    expect(batch.events).toMatchObject([
      { type: 'message.user', text: 'Fix it', provenance: { agentVersion: '0.163.0' } },
      {
        type: 'tool.call',
        filePaths: ['a.ts'],
        text: expect.stringContaining('cat a.ts') as string,
      },
      { type: 'tool.result', isError: true, text: 'boom' },
      { type: 'tool.call', toolName: 'FileChange', filePaths: ['/w/a.ts'] },
      { type: 'tool.result', isError: false },
      { type: 'message.assistant', text: 'Fixed' },
    ]);
    expect(
      JSON.stringify(batch.events.map((event) => ({ ...event, provenance: null }))),
    ).not.toMatch(/injected|private|body/);
    expect(batch.issues).toHaveLength(1);
    expect(batch.ignored).toEqual({
      session_meta: 1,
      'response_item:message': 1,
      'item:Reasoning': 1,
    });
    fixture.user('More');
    expect((await read(batch.cursor)).events.map((e) => e.text)).toEqual(['More']);
  });
});
