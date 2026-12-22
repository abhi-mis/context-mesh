import { describe, expect, it } from 'vitest';
import { Redactor } from '@contextmesh/security';

// Fake credentials are assembled at runtime so secret scanners do not flag this file.
const fill = (n: number): string => 'a1B2c3D4e5'.repeat(Math.ceil(n / 10)).slice(0, n);
const redactor = new Redactor();

const secrets: [rule: string, template: (s: string) => string, secret: string][] = [
  ['anthropic-key', (s) => `key ${s} end`, `sk-ant-${fill(40)}`],
  ['openai-key', (s) => `key ${s} end`, `sk-proj-${fill(40)}`],
  ['stripe-key', (s) => `key ${s} end`, `sk_live_${fill(24)}`],
  ['aws-access-key-id', (s) => `key ${s} end`, `AKIA${'ABCD2345'.repeat(2)}`],
  ['github-token', (s) => `key ${s} end`, `ghp_${fill(36)}`],
  ['gitlab-token', (s) => `key ${s} end`, `glpat-${fill(20)}`],
  ['slack-token', (s) => `key ${s} end`, `xoxb-${fill(24)}`],
  ['google-api-key', (s) => `key ${s} end`, `AIza${fill(35)}`],
  ['supabase-key', (s) => `key ${s} end`, `sb_secret_${fill(30)}`],
  ['npm-token', (s) => `key ${s} end`, `npm_${fill(36)}`],
  ['jwt', (s) => `key ${s} end`, `eyJ${fill(12)}.${fill(20)}.${fill(20)}`],
  ['authorization-header', (s) => `Authorization: Bearer ${s}`, 'opaque-value'],
  ['authorization-header', (s) => `{"authorization":"Basic ${s}"}`, 'dXNlcjpwYXNz'],
  ['bearer-token', (s) => `use bearer ${s}`, fill(24)],
  ['url-credentials', (s) => `postgres://admin:${s}@db.local/app`, 'hunter2'],
  ['secret-flag', (s) => `mysql --password ${s} -h db`, 'hunter-two'],
  ['secret-assignment', (s) => `DB_PASSWORD=${s}`, 'hunter'],
  ['secret-assignment', (s) => `AWS_SECRET_ACCESS_KEY=${s}`, fill(40)],
  ['secret-assignment', (s) => `{"client_secret": "${s}"}`, 'correct horse battery'],
  ['secret-assignment', (s) => String.raw`{\"password\": \"${s}\"}`, 'hunter-two'],
  ['secret-assignment', (s) => `api_key: ${s}`, 'abc12345'],
  ['secret-assignment', (s) => `DB_PASS=${s}`, 'hunter'],
  ['secret-assignment', (s) => `SECRET_KEY=${s}`, fill(50)],
  ['secret-assignment', (s) => `ENCRYPTION_KEY="${s}"`, fill(32)],
  ['secret-assignment', (s) => `SUPABASE_SERVICE_ROLE_KEY=${s}`, fill(40)],
  ['secret-assignment', (s) => `TOKEN=${s}`, fill(3000)],
  ['secret-assignment', (s) => `{"secret": "${s}"}`, fill(3000)],
  [
    'private-key',
    (s) => s,
    `-----BEGIN RSA PRIVATE KEY-----\n${fill(64)}\n-----END RSA PRIVATE KEY-----`,
  ],
  ['private-key', (s) => `cut off: ${s}`, `-----BEGIN PRIVATE KEY-----\n${fill(64)}`],
];

describe('Redactor', () => {
  it.each(secrets)('redacts %s (case %#)', (rule, template, secret) => {
    const { text, counts } = redactor.redact(template(secret));
    expect(text).not.toContain(secret);
    expect(text).toContain(`[REDACTED:${rule}]`);
    expect(counts[rule]).toBe(1);
    expect(redactor.redact(text).text, 'idempotent').toBe(text);
  });

  it.each([
    'interface Login { password: string; token: Token }',
    'const token = getToken(request);',
    'max_tokens: 4096',
    'The password reset flow failed for EL-343',
    'https://example.com:8080/path',
    'export PASSWORD=$OTHER',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(redactor.redact(text)).toEqual({ text, counts: {} });
  });

  it.each([
    'eyJ-',
    'eyJaaaaaaaa.',
    'password=',
    'password="',
    'password=\\"',
    `token='a"`,
    '-----BEGIN ',
    'bearer ',
    'https://a:',
    '--token',
    'a.secret_',
    'authorization: ',
  ])('stays fast on input made to be slow: %s', (part) => {
    const started = performance.now();
    redactor.redact(part.repeat(Math.ceil(400_000 / part.length)));
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('removes NUL characters, also inside secrets', () => {
    const { text } = redactor.redact(`odd \0 text AKIA\0${'ABCD2345'.repeat(2)}`);
    expect(text).toBe('odd  text [REDACTED:aws-access-key-id]');
  });

  it('supports additional rules and rejects non-global patterns', () => {
    const custom = new Redactor([{ id: 'employee', pattern: /EMP-\d+/g }]);
    expect(custom.redact('ask EMP-42').text).toBe('ask [REDACTED:employee]');
    expect(() => new Redactor([{ id: 'bad', pattern: /x/ }])).toThrow(/global/);
  });

  it('stays fast on adversarial input', () => {
    const inputs = ['a', '-', 'password', '-----BEGIN PRIVATE KEY-----', 'a://', 'bearer ', 'eyJ'];
    const start = performance.now();
    for (const input of inputs) redactor.redact(input.repeat(200_000 / input.length));
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
