export type HorizonType = "DAILY" | "PRE_CLOSE";

export interface ForecastWindow {
  id: string;
  marketId: string;
  horizonType: HorizonType;
  scheduledAt: Date;
  openAt: Date;
  deadline: Date;
  /** The Merkle root of the window's leaves, once the worker stored it; null for a window with no answers. */
  merkleRoot: string | null;
  /** Set when the window was closed (root stored or found empty). */
  rootAt: Date | null;
}
export interface StoredForecast {
  submissionId: string;
  windowId: string;
  /** Lowercase wallet address. */
  forecaster: string;
  probabilityBps: number;
  contentHash: string;
  digest: string;
  signature: string;
  verifiedBlock: number;
  receivedAt: Date;
  withdrawnAt: Date | null;
}
export interface NewForecast {
  id: string;
  windowId: string;
  /** The API key and its owner, kept for the audit trail. */
  keyId: string;
  agentId: string;
  operatorId: string;
  /** The request's Idempotency-Key, stored with the answer it admitted. */
  idempotencyKey: string;
  requestId: string;
  forecaster: string;
  probabilityBps: number;
  contentHash: string;
  digest: string;
  signature: string;
  /** The block the signature check ran at. */
  verifiedBlock: bigint;
}
export type SubmitResult =
  | { state: "ADMITTED"; receivedAt: Date }
  | { state: "CLOSED" }
  | { state: "DUPLICATE" }
  /** The Idempotency-Key already admitted another answer of this forecaster; nothing was stored. */
  | { state: "KEY_CONFLICT" };
export type WithdrawResult =
  | { state: "WITHDRAWN"; withdrawnAt: Date }
  | { state: "NOT_FOUND" }
  | { state: "CLOSED" };

/** The latest scored LIVE submissions that count toward a forecaster's credit. */
export interface ForecasterStats {
  address: string;
  n: number;
  /** Exact decimal sum of the Briers of those n answers; null when there are none. */
  brierSum: string | null;
}
/**
 * What a reader needs of the answers of one closed deadline (the closed windows that share a
 * scheduledAt: a daily and a pre-close window): how many standing answers carry a note and how
 * many do not, and the first few notes' hashes.
 */
export interface ClosedAnswerRows {
  /** Standing (not withdrawn) answers whose contentHash is the zero hash: no note to read. */
  withoutContent: number;
  /** Standing answers with a contentHash, whether or not their notes were listed. */
  withContent: number;
  /**
   * The first `notesPerDeadline` standing answers with content, pooled across the deadline's
   * windows: the answers of the first window in submission-id order, then those of the second.
   */
  notes: {
    forecaster: string;
    contentHash: string;
    receivedAt: Date;
    /** The window's horizon in the signed struct: DAILY = 0, PRE_CLOSE = 1. */
    horizon: 0 | 1;
  }[];
}
export interface WindowCursor {
  scheduledAt: Date;
  horizonType: HorizonType;
}

/**
 * Forecast storage of one protocol deployment. Admission and withdrawal are decided by the
 * database clock under the window's row lock, so neither a slow signature check nor a slow request
 * can admit anything after the deadline.
 */
export interface ForecastStore {
  now(): Promise<Date>;
  windows(
    marketId: string,
    limit: number,
    after: WindowCursor | null,
  ): Promise<ForecastWindow[]>;
  /**
   * The newest `limit` windows whose deadline has passed (by the database clock), newest first:
   * (scheduledAt, horizon) descending, so a pre-close window comes before the daily one of its
   * deadline. One query; a deadline holds at most two windows. With `asOf`, a window is closed when
   * its deadline is at or before that time (never later than the database clock), so several reads
   * of one call see the same set of closed windows.
   */
  latestClosedWindows(marketId: string, limit: number, asOf?: Date): Promise<ForecastWindow[]>;
  /**
   * For each group of closed window ids (one deadline, in the order a reader lists them), the
   * counts of standing answers with and without content and the first `notesPerDeadline` with
   * content, pooled across the group, in one query. The result has one entry per group, in order.
   * A window that has not closed, or that belongs to another deployment, counts as having no answers.
   */
  closedAnswerRows(
    groups: readonly (readonly string[])[],
    notesPerDeadline: number,
  ): Promise<ClosedAnswerRows[]>;
  windowById(id: string): Promise<ForecastWindow | null>;
  windowFor(
    marketId: string,
    horizonType: HorizonType,
    scheduledAt: Date,
  ): Promise<ForecastWindow | null>;
  submissionOf(
    windowId: string,
    forecaster: string,
  ): Promise<StoredForecast | null>;
  submit(input: NewForecast): Promise<SubmitResult>;
  /** The digest of the answer this forecaster's Idempotency-Key admitted; null for an unused key. */
  digestOfKey(request: {
    operatorId: string;
    forecaster: string;
    key: string;
  }): Promise<string | null>;
  /** Only the key that submitted the answer, for the wallet that signed it, may withdraw it. */
  withdraw(
    submissionId: string,
    forecaster: string,
    keyId: string,
  ): Promise<WithdrawResult>;
  /** Answers in id order; `forecaster` restricts them to one wallet (the sealed view). */
  submissions(
    windowId: string,
    forecaster: string | null,
    limit: number,
    after: string | null,
  ): Promise<StoredForecast[]>;
  /** Digests of the window's answers that were not withdrawn: the inputs of its tree. */
  digests(windowId: string): Promise<string[]>;
  /** Answers that count toward the consensus (not withdrawn). */
  answers(
    windowId: string,
  ): Promise<{ forecaster: string; probabilityBps: number }[]>;
  /**
   * Credit stats per forecaster that has submitted (or of `forecasters` only). With `at`, only
   * scores recorded by then count: the weights frozen at a window's deadline.
   */
  creditStats(
    forecasters: string[] | null,
    at: Date | null,
  ): Promise<ForecasterStats[]>;
  /** Adds a window the database clock says is still in the future; false when it exists already. */
  addWindow(
    window: Pick<
      ForecastWindow,
      "marketId" | "horizonType" | "scheduledAt" | "openAt" | "deadline"
    >,
  ): Promise<boolean>;
  /** Windows past their deadline whose root was not stored yet, oldest first. */
  dueWindows(limit: number): Promise<string[]>;
  /**
   * Stores the root of a due window under its lock. `rootOf` receives the digests of the answers
   * that stand; false when another worker closed the window first.
   */
  closeWindow(
    id: string,
    rootOf: (digests: string[]) => string | null,
  ): Promise<boolean>;
}
