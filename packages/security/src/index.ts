export interface RedactionRule {
  readonly id: string;
  /** Must have the global flag. Keep it linear: it runs on untrusted, large input. */
  readonly pattern: RegExp;
  /**
   * Returns the replacement for a match, or null to leave it untouched.
   * Defaults to replacing the whole match with `[REDACTED:<id>]`.
   */
  readonly replace?: (groups: readonly (string | undefined)[], marker: string) => string | null;
}

export interface RedactionResult {
  readonly text: string;
  /** Number of replacements per rule id. Never contains the redacted values. */
  readonly counts: Readonly<Record<string, number>>;
}

const SECRET_NAME =
  '(?:password|passwd|passphrase|pwd|secret|token|credential|[_-]pass|(?:api|access|private|account|secret|encryption|signing|master|service[_-]?role)[_-]?key)';

const keepPrefix = (groups: readonly (string | undefined)[], marker: string): string =>
  `${groups[1] ?? ''}${marker}`;

/** Specific token formats run first so that their more informative label wins. */
export const DEFAULT_RULES: readonly RedactionRule[] = [
  {
    id: 'private-key',
    // An unterminated block is redacted to the end of the text.
    pattern:
      /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { id: 'anthropic-key', pattern: /\bsk-ant-[\w-]{16,}/g },
  { id: 'openai-key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[\w-]{20,}/g },
  { id: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { id: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { id: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g },
  { id: 'gitlab-token', pattern: /\bglpat-[\w-]{20,}/g },
  { id: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'slack-webhook', pattern: /https:\/\/hooks\.slack\.com\/services\/[\w/]+/g },
  { id: 'google-api-key', pattern: /\bAIza[\w-]{35}/g },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}/g },
  { id: 'supabase-key', pattern: /\bsb_secret_[\w-]{16,}/g },
  // Starts only where a token starts. Otherwise `eyJ-eyJ-eyJ…` takes quadratic time.
  { id: 'jwt', pattern: /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g },
  {
    id: 'authorization-header',
    pattern:
      /(\b(?:proxy-)?authorization\\?["']?\s{0,5}[:=]\s{0,5}\\?["']?(?:(?:bearer|basic|token|digest|apikey)\s{1,5})?)(?!\[REDACTED|(?:bearer|basic|token|digest|apikey)\s)[^\s"'\\,;]{6,}/gi,
    replace: keepPrefix,
  },
  {
    id: 'bearer-token',
    pattern: /(\bbearer\s{1,5})(?=[\w.~+/=-]{0,200}\d)[\w.~+/=-]{16,}/gi,
    replace: keepPrefix,
  },
  {
    id: 'url-credentials',
    pattern:
      /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"']{0,100}:)(?!\[REDACTED)[^\s/@"']{1,200}(?=@)/gi,
    replace: keepPrefix,
  },
  {
    id: 'secret-flag',
    pattern: new RegExp(
      `(--[a-z-]{0,30}${SECRET_NAME}(?:\\s{1,5}|=)["']?)(?!\\[REDACTED|-|\\$)[^\\s"']+`,
      'gi',
    ),
    replace: keepPrefix,
  },
  {
    id: 'secret-assignment',
    // name [:=] value, quoted (possibly JSON-escaped) or bare.
    pattern: new RegExp(
      `((?<![\\w-])[\\w.-]{0,40}${SECRET_NAME}\\d{0,3}\\\\?["']?\\s{0,5}[:=]\\s{0,5})` +
        `(?:(\\\\?["'])((?:(?!\\2)[^\\r\\n])+)\\2|([^\\s"'\`,;(){}[\\]<>]+))`,
      'gi',
    ),
    replace: (groups, marker) => {
      const [, prefix = '', quote, quoted, bare] = groups;
      if (quoted !== undefined) {
        return quoted.length < 4 || quoted.startsWith('[REDACTED')
          ? null
          : `${prefix}${quote ?? ''}${marker}${quote ?? ''}`;
      }
      if (bare === undefined || bare.startsWith('$')) return null;
      // Bare values are often code (`password: string`), so require evidence of a secret:
      // an ENV_STYLE= assignment, or a value containing a digit.
      const envStyle = /^[A-Z0-9_]+=$/.test(prefix);
      return envStyle || (bare.length >= 6 && /\d/.test(bare)) ? `${prefix}${marker}` : null;
    },
  },
];

/**
 * Best-effort, pattern-based redaction. It reduces accidental persistence of common
 * credential formats; it does NOT guarantee that every secret is found.
 */
export class Redactor {
  readonly #rules: readonly RedactionRule[];

  constructor(extraRules: readonly RedactionRule[] = [], baseRules = DEFAULT_RULES) {
    this.#rules = [...extraRules, ...baseRules];
    for (const rule of this.#rules) {
      if (!rule.pattern.global) {
        throw new Error(`Redaction rule "${rule.id}" must use the global flag`);
      }
    }
  }

  redact(input: string): RedactionResult {
    const counts: Record<string, number> = {};
    // Node.js 22 cuts stored text off at a NUL. One inside a secret would also hide it from the rules.
    let text = input.replaceAll('\0', '');
    for (const rule of this.#rules) {
      const marker = `[REDACTED:${rule.id}]`;
      text = text.replace(rule.pattern, (...args: unknown[]) => {
        const match = args[0] as string;
        const offsetIndex = args.findIndex((arg) => typeof arg === 'number');
        const groups = args.slice(0, offsetIndex) as (string | undefined)[];
        const replacement = rule.replace ? rule.replace(groups, marker) : marker;
        if (replacement === null) return match;
        counts[rule.id] = (counts[rule.id] ?? 0) + 1;
        return replacement;
      });
    }
    return { text, counts };
  }
}
