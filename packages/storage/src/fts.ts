/** Whether every search term must match, or any of them. */
export type MatchMode = 'all' | 'any';

/** Too common to say anything about a match, and expensive because nearly every message has them. */
const COMMON = new Set(
  (
    'a about after all an and any are as at be been but by can could did do does for from had has have ' +
    'how i if in into is it its me my no not of on or our should so than that the their then there ' +
    'these they this to use was we were what when where which who why will with would you your'
  ).split(' '),
);

/**
 * Turns user input into an FTS5 query. Each term is quoted so FTS5 operators are treated
 * literally (`EL-343` becomes a phrase). When any term is enough, common words are left out.
 */
export function toFtsQuery(input: string, mode: MatchMode = 'all'): string | null {
  const all = input.split(/\s+/).filter((term) => /[\p{L}\p{N}]/u.test(term));
  const telling = all.filter((term) => !COMMON.has(term.toLowerCase().replace(/\W+$/, '')));
  const terms = mode === 'any' && telling.length > 0 ? telling : all;
  return terms.length === 0
    ? null
    : terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(mode === 'any' ? ' OR ' : ' ');
}
