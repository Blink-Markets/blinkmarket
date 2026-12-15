export * from "./modules.ts";
export * from "./protocol-reducer.ts";
export * from "./execution.ts";
export * from "./jobs.ts";
export type { MarketRef, ChainCursor, MarketSpec, Quote } from "@blink/schemas";

export type JobType =
  | "forecast.schedule"
  | "alert.deliver"
  | "alert.evaluate"
  | "evaluation.score"
  | "operations.prune";
export type Job<T extends JobType = JobType> = {
  id: string;
  type: T;
  dedupeKey: string;
  resourceId: string;
  requestId: string;
  attempt: number;
  nextRunAt: string;
  state: "QUEUED" | "LEASED" | "SUCCEEDED" | "DEAD";
  leaseOwner: string | null;
  leaseUntil: string | null;
  leaseToken: string;
};
export type Unimplemented = { status: "not-implemented"; module: string };
// Provide no default adapter that succeeds; until a use case is implemented, nothing may produce signatures or fund side effects.
export * from "./network-policy.ts";
export * from "./forecast-windows.ts";
export * from "./brier.ts";

export * from "./forecast-merkle.ts";
export * from "./consensus.ts";
