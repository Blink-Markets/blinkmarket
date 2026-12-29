import type { ReaderError, ReaderErrorKind } from "../../lib/api/reader.ts";

// The words for a failed read of the public API, shared by the live market page and the testnet
// markets list. It imports the reader's types only: the reader itself (and zod with it) is never loaded
// by importing this file.

export type Failure = { kind: ReaderErrorKind; retryAfterSeconds?: number | undefined };

/** What a rejected read says: the reader's error, or, for anything else, an API that cannot be reached. */
export function failureOf(reason: unknown): Failure {
  // By name, because the class itself comes with the reader.
  if (!(reason instanceof Error) || reason.name !== "ReaderError") return { kind: "UNREACHABLE" };
  const { kind, retryAfterSeconds } = reason as ReaderError;
  return { kind, retryAfterSeconds };
}

export function failureMessage({ kind, retryAfterSeconds }: Failure): string {
  switch (kind) {
    case "UNREACHABLE":
      return "The API could not be reached.";
    case "RATE_LIMITED":
      return retryAfterSeconds === undefined
        ? "The API is busy; try again shortly."
        : `The API is busy; try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}.`;
    case "NOT_FOUND":
      return "The API did not return forecast windows for this market.";
    case "SERVER":
      return "The API returned an error.";
    case "INVALID":
      return "The API returned a response this page could not read.";
  }
}
