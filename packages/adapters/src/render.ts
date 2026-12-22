/** Readable `key: value` form, which also lets redaction recognize secret-looking keys. */
export function renderToolInput(name: string, input: Record<string, unknown>): string {
  const lines = Object.entries(input).map(
    ([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
  );
  return [name, ...lines].join('\n');
}
