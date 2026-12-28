import { getContentJson as readContent, listForecasts as readForecasts } from "../../lib/api/reader.ts";
import { RecentReads } from "./recent-reads.ts";

// The reader's answers and notes with a memory, for the reasoning section: a market opened again draws them
// without a request. A failed read is never kept, so "Try again" always reads.

const answers = new RecentReads<Awaited<ReturnType<typeof readForecasts>>>(20);
const notes = new RecentReads<unknown>(60);

/** The first page of a closed window's answers. A kept one is returned at once and, when old, read again for the next time. */
export async function listForecasts(marketId: string, windowId: string) {
  const key = `${marketId}/${windowId}`;
  const readAt = Date.now();
  const read = async () => {
    const page = await readForecasts(marketId, windowId);
    answers.keep(key, page, readAt);
    return page;
  };
  const kept = answers.peek(key);
  if (kept === undefined) return read();
  if (answers.isOld(key)) void read().catch(() => undefined);
  return kept;
}

/** The JSON behind a hash. The hash names the bytes, so a kept body never gets old. */
export async function getContentJson(hash: string) {
  const kept = notes.peek(hash);
  if (kept !== undefined) return kept;
  const body = await readContent(hash);
  notes.keep(hash, body, 0);
  return body;
}
