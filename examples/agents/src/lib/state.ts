import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import { isCanonicalHttpsUrl, isEtag, isLastModified, isMediaType } from "./fetcher.ts";

/** A fill that was sent and whose outcome this agent has not learned yet (see roles/trader.ts). A sale has its `action` and why it was made. */
export type PendingFill = { digest: Hex; expiresAt: string; txHash?: Hex; action?: "SELL"; reason?: string };

/**
 * The creation transaction of an intent: its nonce, and the numbers (as decimal strings) that were computed once and sent.
 * `txHash` is saved when the node accepts the transaction (absent: it may never have been sent); `unsentTicks` counts the
 * ticks on which the attempt's nonce was not taken and a send of it could not even be estimated.
 */
export type CreateAttempt = {
  nonce: number;
  closeAt: string;
  proposalDeadline: string;
  hardDeadline: string;
  maxPairs: string;
  txHash?: Hex;
  unsentTicks?: number;
};

/** A market a creator has chosen to create: the exact spec bytes and their hash, saved before anything is sent. */
export type CreateIntent = {
  key: string;
  specHash: Hex;
  /** The spec exactly as uploaded (UTF-8 text); its keccak256 is `specHash`. */
  spec: string;
  closeInSeconds: number;
  maxPairs: number;
  suggestionId?: string;
  /**
   * The creation that was sent for this item, saved before it is sent: the nonce it was given and the
   * exact windows and size it carries, so that an unresolved send is repeated with the same nonce and
   * can land at most once (see roles/creator.ts).
   */
  attempt?: CreateAttempt;
};

/** An answer the forecaster decided on and saved before uploading anything (see roles/forecaster.ts). */
export type ForecastIntent = {
  windowId: string;
  kind: "analysis" | "carry_forward";
  noteBytes: string;
  probabilityBps: number;
  /** The `sources` table to commit when this answer is submitted: the fingerprints the note was based on. */
  next?: WatchRecord["sources"];
  /** Saved before the first submit: the platform may already hold this answer. */
  sent?: boolean;
};

/**
 * What the forecaster remembers of one market: what each followed source looked like at the last
 * successful check, and the record of its own answers (see roles/forecaster.ts).
 */
export type WatchRecord = {
  /**
   * By source URL: the fingerprint of its normalised text, its validators and the URL they belong to
   * (where the redirects ended), and when it was checked (unix seconds).
   */
  sources: Record<string, { fingerprint: Hex; etag?: string; lastModified?: string; finalUrl?: string; checkedAt: number }>;
  /** A cursor the server issued for the windows list; never built by the agent. Absent for the first page. */
  windowsCursor?: string;
  /** The agent's last answer: the digest it signed, its window, when it last ran the model, and the probability. */
  prior?: { digest: Hex; windowId: string; analysedAt: number; answeredAt: number; scheduledAt?: number; probabilityBps: number };
  /** An answer decided and saved before anything was uploaded, so that a restart resends identical bytes. One per market. */
  intent?: ForecastIntent;
  /**
   * Intents whose answer may already be held by the platform and that only wait for their window to close
   * (see `settleIntent` in roles/forecaster.ts), by window id. They are kept apart from `intent`, so that
   * the next window of the market, which may open before this one closes, can get its own.
   */
  kept?: Record<string, ForecastIntent>;
  /** Raw source bytes to archive once their window has closed. */
  pendingSnapshots?: { hash: Hex; mediaType: string; windowId: string }[];
};

/**
 * How far one event query has read: the first block it has not read yet, and what it found so far,
 * as strings of the query's own choosing (a market id, a dispute id, a spec hash). See lib/events.ts.
 */
export type EventScan = { next: number; found: string[] };

/** What the agent knows of the chain it reads events from. */
export type ChainState = {
  /** The first block that can hold an event of this wallet written under this state: the head when the state was first created. */
  origin: number;
  /** One cursor per query kind. */
  scans: Record<string, EventScan>;
  /**
   * Set when the state was created by a process whose roles do not scan: the wallet's earlier
   * transactions were not checked against `origin`. The check is made when a scanning role first
   * runs with this state, and this flag is then removed.
   */
  unchecked?: true;
};

/**
 * What an agent must remember across restarts. The API secret is not here: it is issued again at
 * every start, and only the id of the key is kept so that the old key can be revoked.
 */
export type AgentState = {
  apiKeyId?: string;
  /** Commit-reveal salts, by whatever key the role chooses (for example a dispute id). */
  salts: Record<string, string>;
  /** Market ids a role has already acted on, by action name. */
  acted: Record<string, string[]>;
  /** Fills in flight, by market id. */
  fills: Record<string, PendingFill>;
  /** Markets a creator chose and has not finished, by `draft:<key>` or `suggestion:<id>`. */
  intents?: Record<string, CreateIntent>;
  /** What the forecaster watches and has answered, by market id. */
  watch?: Record<string, WatchRecord>;
  /** Where the chain reads start and how far each has got (see lib/events.ts). */
  chain?: ChainState;
};

const FILE = "state.json";

export const emptyState = (): AgentState => ({ salts: {}, acted: {}, fills: {} });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isHash = (v: unknown): boolean => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const isTime = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isString = (v: unknown): boolean => typeof v === "string";
const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === "string";
// A forecast is 1 to 9999 basis points, as the API takes it.
const isBps = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 9999;

function validSources(sources: Record<string, unknown>): boolean {
  for (const [url, entry] of Object.entries(sources))
    if (
      !isCanonicalHttpsUrl(url) ||
      !isRecord(entry) ||
      !isHash(entry.fingerprint) ||
      !isTime(entry.checkedAt) ||
      !(entry.etag === undefined || isEtag(entry.etag)) ||
      !(entry.lastModified === undefined || isLastModified(entry.lastModified)) ||
      !(entry.finalUrl === undefined || isCanonicalHttpsUrl(entry.finalUrl))
    )
      return false;
  return true;
}

function validIntent(intent: unknown): boolean {
  return (
    isRecord(intent) &&
    isString(intent.windowId) &&
    (intent.kind === "analysis" || intent.kind === "carry_forward") &&
    isString(intent.noteBytes) &&
    isBps(intent.probabilityBps) &&
    (intent.next === undefined || (isRecord(intent.next) && validSources(intent.next))) &&
    (intent.sent === undefined || typeof intent.sent === "boolean")
  );
}

function validWatchRecord(v: unknown): boolean {
  if (!isRecord(v) || !isRecord(v.sources) || !isOptionalString(v.windowsCursor)) return false;
  if (!validSources(v.sources)) return false;
  const { prior, intent, kept, pendingSnapshots } = v;
  if (
    prior !== undefined &&
    !(
      isRecord(prior) &&
      isHash(prior.digest) &&
      isString(prior.windowId) &&
      isTime(prior.analysedAt) &&
      isTime(prior.answeredAt) &&
      (prior.scheduledAt === undefined || isTime(prior.scheduledAt)) &&
      isBps(prior.probabilityBps)
    )
  )
    return false;
  if (intent !== undefined && !validIntent(intent)) return false;
  if (
    kept !== undefined &&
    !(isRecord(kept) && Object.entries(kept).every(([windowId, entry]) => validIntent(entry) && (entry as { windowId: string }).windowId === windowId))
  )
    return false;
  if (
    pendingSnapshots !== undefined &&
    !(
      Array.isArray(pendingSnapshots) &&
      pendingSnapshots.every((s) => isRecord(s) && isHash(s.hash) && isMediaType(s.mediaType) && isString(s.windowId))
    )
  )
    return false;
  return true;
}

const isBlock = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function validChain(v: unknown): boolean {
  if (!isRecord(v) || !isBlock(v.origin) || !isRecord(v.scans) || !(v.unchecked === undefined || v.unchecked === true)) return false;
  return Object.values(v.scans).every(
    (scan) => isRecord(scan) && isBlock(scan.next) && Array.isArray(scan.found) && scan.found.every(isString),
  );
}

/** The state in `dir`, or an empty one when there is none yet. A damaged file is an error, never reset. */
export async function loadState(dir: string): Promise<AgentState> {
  return (await loadStateFile(dir)).state;
}

/** Like `loadState`, and says whether the file existed: a new state and an old one without a chain record are told apart by it. */
export async function loadStateFile(dir: string): Promise<{ state: AgentState; existed: boolean }> {
  let raw: string;
  try {
    raw = await readFile(join(dir, FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: emptyState(), existed: false };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("STATE_CORRUPT");
  }
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.salts) ||
    !isRecord(parsed.acted) ||
    !isRecord(parsed.fills) ||
    (parsed.intents !== undefined && !isRecord(parsed.intents)) ||
    (parsed.watch !== undefined && !(isRecord(parsed.watch) && Object.values(parsed.watch).every(validWatchRecord))) ||
    (parsed.chain !== undefined && !validChain(parsed.chain)) ||
    (parsed.apiKeyId !== undefined && typeof parsed.apiKeyId !== "string")
  )
    throw new Error("STATE_CORRUPT");
  return { state: parsed as AgentState, existed: true };
}

/** Writes a file and flushes it to the disk before returning, so that a later rename or reference never outlives the bytes. */
export async function writeFileDurably(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const handle = await open(path, "w", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes to a temporary file (flushed) and renames it over the old one, so a crash leaves one whole file. */
export async function saveState(dir: string, state: AgentState): Promise<void> {
  await mkdir(dir, { recursive: true });
  const temporary = join(dir, FILE + ".tmp");
  await writeFileDurably(temporary, JSON.stringify(state, null, 2) + "\n");
  await rename(temporary, join(dir, FILE));
}
