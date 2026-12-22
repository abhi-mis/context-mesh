import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const time = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

class JsonlFixture {
  protected n = 0;
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
  }
  record(record: object): this {
    appendFileSync(this.file, `${JSON.stringify(record)}\n`);
    return this;
  }
}

/** Synthetic rollouts in the record shapes observed in Codex 0.151 to 0.169. */
export class CodexFixture extends JsonlFixture {
  constructor(home: string, cwd: string, id: string, meta: object = { thread_source: 'user' }) {
    super(join(home, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${id}.jsonl`));
    this.record({
      timestamp: time(0),
      ordinal: 0,
      type: 'session_meta',
      payload: { id, cwd, cli_version: '0.163.0', source: 'cli', git: { branch: 'main' }, ...meta },
    });
  }
  item(item: object): this {
    const n = ++this.n;
    return this.record({
      timestamp: time(n),
      ordinal: n,
      type: 'event_msg',
      payload: { type: 'item_completed', item: { id: `item-${n}`, ...item } },
    });
  }
  user(text: string): this {
    return this.item({ type: 'UserMessage', content: [{ type: 'text', text }] });
  }
  assistant(text: string): this {
    return this.item({ type: 'AgentMessage', content: [{ type: 'Text', text }] });
  }
}

/** Synthetic transcripts in the step shapes observed in the Antigravity app and IDE. */
export class AntigravityFixture extends JsonlFixture {
  constructor(geminiDir: string, id: string, application = 'antigravity') {
    super(
      join(geminiDir, application, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'),
    );
  }
  step(type: string, fields: object = {}): this {
    const n = this.n++;
    return this.record({
      step_index: n,
      source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
      type,
      status: 'DONE',
      created_at: time(n),
      ...fields,
    });
  }
  user(text: string): this {
    return this.step('USER_INPUT', {
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>`,
    });
  }
  assistant(content: string): this {
    return this.step('PLANNER_RESPONSE', { content });
  }
}
