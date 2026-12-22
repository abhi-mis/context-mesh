import { describe, expect, it } from 'vitest';
import { checkServer, parseProjectAddress } from '@contextmesh/collaboration';

const REF = 'abcdefghijklmnopqrst';
const URL_ = `https://${REF}.supabase.co`;

describe('parseProjectAddress', () => {
  it.each([
    URL_,
    `${URL_}/rest/v1/`,
    ` ${REF}.supabase.co `,
    REF,
    `https://supabase.com/dashboard/project/${REF}`,
    `https://supabase.com/dashboard/project/${REF}/sql/new?x=1`,
  ])('understands %s', (input) => {
    expect(parseProjectAddress(input)).toBe(URL_);
  });

  it.each(['', 'http://team.example', 'ftp://x', 'https://user:pw@team.example'])(
    'refuses "%s"',
    (input) => {
      expect(parseProjectAddress(input)).toBeNull();
    },
  );
});

describe('checkServer', () => {
  /** Answers as recorded from a hosted project. */
  const check = (settings: [number, string], call: [number, string]) =>
    checkServer({ url: URL_, key: 'sb_publishable_x' }, (input) => {
      const [status, body] =
        typeof input === 'string' && input.includes('/auth/') ? settings : call;
      return Promise.resolve(new Response(body, { status }));
    });
  const denied: [number, string] = [401, '{"code":"42501","message":"permission denied"}'];
  const missing: [number, string] = [404, '{"code":"PGRST202"}'];

  it('tells what is missing', async () => {
    expect(await check([200, '{"external":{"github":true}}'], denied)).toEqual({
      problem: null,
      database: true,
      github: true,
    });
    expect(await check([200, '{"external":{"github":false}}'], missing)).toEqual({
      problem: null,
      database: false,
      github: false,
    });
    expect((await check([401, '{"message":"Invalid API key"}'], denied)).problem).toBe('wrong-key');
    expect((await check([404, '<html>'], [404, '<html>'])).problem).toBe('not-supabase');
  });
});
