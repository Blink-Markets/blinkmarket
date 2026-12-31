// What the market pages read last, kept in memory so that a visitor who comes back finds the page as it was
// left: drawn at once, so the browser can restore the scroll position, and read again in the background when
// it is old. Nothing is stored in the browser: a full reload starts empty and reads anew.

/** A result older than this is read again when a page that shows it is opened. */
export const FRESH_MS = 30_000;

type Entry<T> = { value: T; readAt: number; incomplete: boolean };

/** The last `limit` results; the one kept longest ago is dropped first. */
export class RecentReads<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #limit: number;
  constructor(limit: number) {
    this.#limit = limit;
  }
  /** The kept result, or undefined. Safe to call while rendering: it changes nothing. */
  peek(key: string): T | undefined {
    return this.#entries.get(key)?.value;
  }
  /** Whether there is no result, or one that should be read again: an incomplete one, or one older than FRESH_MS. */
  isOld(key: string, now = Date.now()): boolean {
    const entry = this.#entries.get(key);
    return entry === undefined || entry.incomplete || now - entry.readAt > FRESH_MS;
  }
  /** Puts in place of a kept result one that holds more: it is as old as before, and as incomplete. */
  add(key: string, value: T): void {
    const known = this.#entries.get(key);
    if (known !== undefined) known.value = value;
  }
  /**
   * Keeps a result by the time its read began; a result of an earlier read never replaces a later one.
   * `incomplete` says that part of it could not be read.
   */
  keep(key: string, value: T, readAt: number, incomplete = false): void {
    const known = this.#entries.get(key);
    if (known !== undefined && known.readAt > readAt) return;
    this.#entries.delete(key);
    this.#entries.set(key, { value, readAt, incomplete });
    if (this.#entries.size > this.#limit) this.#entries.delete(this.#entries.keys().next().value!);
  }
}
