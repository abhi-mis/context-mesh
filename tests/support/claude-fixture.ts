import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Builds synthetic transcripts in the record shapes observed in Claude Code 2.1. */
export class ClaudeFixture {
  readonly file: string;
  #n = 0;

  constructor(
    readonly configDir: string,
    readonly cwd: string,
    readonly sessionId: string,
  ) {
    this.file = join(
      configDir,
      'projects',
      cwd.replace(/[^a-zA-Z0-9]/g, '-'),
      `${sessionId}.jsonl`,
    );
    mkdirSync(dirname(this.file), { recursive: true });
  }

  #buffer: string[] | null = null;

  raw(text: string): this {
    if (this.#buffer) this.#buffer.push(text);
    else appendFileSync(this.file, text);
    return this;
  }

  /** Writes many messages with one append; separate appends are slow on Windows. */
  users(count: number): this {
    this.#buffer = [];
    for (let i = 0; i < count; i++) this.user(`message ${i}`);
    const text = this.#buffer.join('');
    this.#buffer = null;
    return this.raw(text);
  }

  record(record: object): this {
    return this.raw(`${JSON.stringify(record)}\n`);
  }

  conversation(type: 'user' | 'assistant', content: unknown, extra: object = {}): this {
    const n = ++this.#n;
    return this.record({
      type,
      uuid: `${this.sessionId}-r${n}`,
      parentUuid: null,
      sessionId: this.sessionId,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
      cwd: this.cwd,
      gitBranch: 'main',
      version: '2.1.197',
      isSidechain: false,
      message: { role: type, content, ...(type === 'assistant' && { model: 'claude-test' }) },
      ...extra,
    });
  }

  user(content: unknown, extra?: object): this {
    return this.conversation('user', content, extra);
  }

  assistant(content: unknown, extra?: object): this {
    return this.conversation('assistant', content, extra);
  }
}

export const SESSION_A = 'aaaaaaaa-0000-4000-8000-000000000001';
export const SESSION_B = 'bbbbbbbb-0000-4000-8000-000000000002';
