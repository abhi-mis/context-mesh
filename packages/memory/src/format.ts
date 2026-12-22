import type { ConversationMessage } from '@contextmesh/contracts';
import type { HistoryPage, SessionSummary } from './index.js';

/** Length up to which text is given in overviews and search results. */
export const EXCERPT = 600;
const MESSAGE_LIMIT = 4000;

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function toPage(
  session: SessionSummary,
  messages: readonly Pick<ConversationMessage, 'role' | 'timestamp' | 'text'>[],
  offset: number,
  limit: number,
): HistoryPage {
  const end = offset + limit;
  return {
    session,
    messages: messages.slice(offset, end).map(({ role, timestamp, text }) => ({
      role,
      timestamp,
      text: clip(text, MESSAGE_LIMIT),
    })),
    nextOffset: end < messages.length ? end : null,
  };
}
