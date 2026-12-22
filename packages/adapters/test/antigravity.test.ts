import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AntigravityAdapter, sessionFromHook } from '@contextmesh/adapters';
import { AntigravityFixture } from '../../../tests/support/agent-fixtures.js';
import { SESSION_A, SESSION_B } from '../../../tests/support/claude-fixture.js';
import { tempDir } from '../../../tests/support/temp-dir.js';

describe('AntigravityAdapter', () => {
  it('discovers conversations of every application, with an unknown workspace', async () => {
    const geminiDir = tempDir();
    const adapter = new AntigravityAdapter({ geminiDir });
    expect(await adapter.detect()).toMatchObject({ detected: false });
    const fixture = new AntigravityFixture(geminiDir, SESSION_A).user('a');
    new AntigravityFixture(geminiDir, SESSION_B, 'antigravity-ide').user('b');
    const refs = await adapter.discoverSessions({ kind: 'project', path: '/any' });
    expect(refs.map((r) => r.nativeSessionId).sort()).toEqual([SESSION_A, SESSION_B]);
    expect(refs.every((r) => !r.workspaceKnown)).toBe(true);
    const payload = { conversationId: SESSION_A, transcriptPath: fixture.file };
    expect(await sessionFromHook(adapter, payload)).toMatchObject({ sourcePath: fixture.file });
  });

  it('normalizes steps, including quoted arguments and repeated indexes', async () => {
    const geminiDir = tempDir();
    const adapter = new AntigravityAdapter({ geminiDir });
    const target = join(geminiDir, 'app', 'a.ts');
    new AntigravityFixture(geminiDir, SESSION_A)
      .user('Fix it')
      .step('PLANNER_RESPONSE', {
        thinking: 'private',
        content: 'On it',
        model: 'm',
        tool_calls: [
          { name: 'view_file', args: { AbsolutePath: JSON.stringify(target) } },
          { name: 'noop' },
        ],
      })
      .step('VIEW_FILE', { content: 'output', status: 'ERROR' })
      .step('RUN_COMMAND', { status: 'RUNNING', content: '' })
      .step('SYSTEM_MESSAGE', { source: 'SYSTEM', content: 'injected' })
      .step('PLANNER_RESPONSE', { step_index: 1, content: 'Another answer' })
      .record({ step_index: 'bad' });
    const [ref] = await adapter.discoverSessions({ kind: 'all' });
    if (!ref) throw new Error('not discovered');
    expect(await adapter.readHeader(ref)).toMatchObject({ cwd: null, pathEvidence: [target] });
    for await (const { events, issues, ignored } of adapter.readEvents(ref, null)) {
      expect(events).toMatchObject([
        { type: 'message.user', text: 'Fix it' },
        { type: 'message.assistant', text: 'On it', model: 'm' },
        { type: 'tool.call', toolName: 'view_file', filePaths: [target] },
        { type: 'tool.call', toolName: 'noop', filePaths: [] },
        { type: 'tool.result', isError: true, text: 'output' },
        { type: 'message.assistant', text: 'Another answer' },
      ]);
      expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
      expect(JSON.stringify(events.map((event) => ({ ...event, provenance: null })))).not.toMatch(
        /private|injected/,
      );
      expect(issues).toHaveLength(1);
      expect(ignored).toEqual({
        'MODEL:RUN_COMMAND:RUNNING': 1,
        'SYSTEM:SYSTEM_MESSAGE:DONE': 1,
      });
    }
  });
});
