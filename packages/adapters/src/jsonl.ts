import type { FileHandle } from 'node:fs/promises';

export interface JsonlLine {
  readonly start: number;
  /** Offset just past the terminating newline. */
  readonly end: number;
  /** Null if the line exceeded the size limit and was skipped. */
  readonly text: string | null;
}

const CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Reads newline-terminated lines starting at a byte offset. An unterminated final line is
 * not returned, because the writer may still be appending to it. Offsets are bytes, not
 * characters, so multi-byte text and chunk boundaries are safe.
 */
export async function* readLines(
  file: FileHandle,
  offset: number,
  maxLineBytes = MAX_LINE_BYTES,
): AsyncGenerator<JsonlLine> {
  let position = offset;
  let lineStart = offset;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let oversized = false;

  for (;;) {
    const { bytesRead, buffer } = await file.read(
      Buffer.allocUnsafe(CHUNK_BYTES),
      0,
      CHUNK_BYTES,
      position,
    );
    if (bytesRead === 0) return;
    const chunk = buffer.subarray(0, bytesRead);
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, from);
      const piece = chunk.subarray(from, newline === -1 ? undefined : newline);
      pendingBytes += piece.length;
      if (pendingBytes > maxLineBytes) {
        oversized = true;
        pending = [];
      }
      if (!oversized) pending.push(piece);
      if (newline === -1) break;

      const end = position + newline + 1;
      yield {
        start: lineStart,
        end,
        text: oversized ? null : Buffer.concat(pending).toString('utf8'),
      };
      lineStart = end;
      from = newline + 1;
      pending = [];
      pendingBytes = 0;
      oversized = false;
    }
    position += bytesRead;
  }
}
