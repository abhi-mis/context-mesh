import { describe, expect, it } from 'vitest';
import { AgentEventSchema, deterministicId } from '@contextmesh/contracts';

describe('deterministicId', () => {
  it('is stable and does not confuse part boundaries', () => {
    expect(deterministicId('a', 'b')).toBe(deterministicId('a', 'b'));
    expect(deterministicId('ab', 'c')).not.toBe(deterministicId('a', 'bc'));
  });
});

describe('AgentEventSchema', () => {
  it('rejects events without provenance or timestamp', () => {
    expect(
      AgentEventSchema.safeParse({
        schemaVersion: 1,
        type: 'message.user',
        id: 'x',
        sessionId: 's',
        text: '',
        truncated: false,
      }).success,
    ).toBe(false);
  });
});
