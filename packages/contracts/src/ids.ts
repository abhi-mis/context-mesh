import { createHash } from 'node:crypto';

/** Version of every persisted contract. Bump on breaking shape changes. */
export const SCHEMA_VERSION = 1;

/**
 * Stable identifier derived from its parts. The same input always yields the same id,
 * which is what makes repeated imports idempotent. Parts are length-prefixed so that
 * ("ab","c") and ("a","bc") cannot collide.
 */
export function deterministicId(...parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(`${Buffer.byteLength(part)}:${part}`);
  return hash.digest('hex').slice(0, 32);
}
