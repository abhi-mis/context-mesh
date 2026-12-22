import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type AgentKey = 'claude-code' | 'codex' | 'antigravity' | 'other';

/** Class names are written out in full so that Tailwind finds them. */
export const AGENTS: Record<AgentKey, { name: string; fill: string; line: string }> = {
  'claude-code': { name: 'Claude Code', fill: 'bg-claude', line: 'border-claude' },
  codex: { name: 'Codex', fill: 'bg-codex', line: 'border-codex' },
  antigravity: { name: 'Antigravity', fill: 'bg-antigravity', line: 'border-antigravity' },
  other: { name: 'Other', fill: 'bg-other', line: 'border-other' },
};

/** Handoff authors are client names such as "codex-mcp-client". */
export function agentKey(name: string): AgentKey {
  const lower = name.toLowerCase();
  if (lower.includes('claude')) return 'claude-code';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('antigravity')) return 'antigravity';
  return 'other';
}

export function Button({
  tone = 'quiet',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'main' | 'quiet' | 'plain' | 'danger' }) {
  const tones = {
    main: 'bg-action text-action-fg hover:bg-action-hover px-2.5 py-1',
    quiet: 'bg-quiet text-quiet-fg hover:opacity-85 px-2.5 py-1',
    plain: 'text-link hover:underline',
    danger: 'text-danger hover:underline',
  };
  return (
    <button
      type="button"
      className={`cursor-pointer rounded-xs disabled:cursor-default disabled:opacity-50 ${tones[tone]}`}
      {...props}
    />
  );
}

export const fieldClass =
  'w-full rounded-xs border border-field-line bg-field px-2 py-1 text-field-fg placeholder:text-muted';

export function Problem({ message }: { message: string | null }) {
  return message === null ? null : (
    <p role="alert" className="px-3 py-2 text-danger">
      {message}
    </p>
  );
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2 px-3 py-4">
      <p className="font-semibold">{title}</p>
      <div className="max-w-prose space-y-2 text-muted">{children}</div>
    </div>
  );
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
];

export function Time({ at }: { at: string }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const seconds = (date.getTime() - Date.now()) / 1000;
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size);
  return (
    <time dateTime={at} title={date.toLocaleString()}>
      {unit ? relative.format(Math.trunc(seconds / unit[1]), unit[0]) : 'just now'}
    </time>
  );
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
