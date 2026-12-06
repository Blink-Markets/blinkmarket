// The data the demo video draws: one fleet run, reduced to what the video shows.
//
// `video/scripts/demo-capture.ts` writes this shape from a fleet run directory, and the committed
// `sample-run.json` has it too. `parseRun` is the only way a run file enters the composition: it
// refuses anything that is not this shape, and anything that looks like a secret, a URL or a full
// wallet address or transaction hash, so a bad file stops the render instead of reaching a frame.
import { ROLES, type RoleId } from "../roles.ts";

export const RUN_SCHEMA = "blink.demo-run/1";

/** One step of the live run. */
export const EVENT_KINDS = ["created", "opened", "quote", "fill", "forecast", "closed", "proposal", "challenge", "vote", "round", "appeal", "final", "redeemed"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** The role that acts in a step: the character the video shows for it. */
export const ROLE_OF_KIND: Record<EventKind, RoleId> = {
  created: "creator", opened: "keeper", quote: "maker", fill: "trader", forecast: "forecaster", closed: "keeper", proposal: "proposer",
  challenge: "challenger", vote: "juror", round: "keeper", appeal: "proposer", final: "keeper", redeemed: "trader",
};

export type RunAgent = { name: string; roles: RoleId[]; /** Shortened: first and last four hex digits. */ address: string };
export type RunEvent = {
  kind: EventKind;
  /** The agent that acted; empty for a step the converter derives from the others (the close). */
  agent: string;
  /** Real seconds since the run's first log line. */
  t: number;
  market?: string;
  pairs?: string;
  side?: "YES" | "NO";
  quantity?: string;
  priceBps?: number;
  probabilityBps?: number;
  outcome?: "YES" | "NO" | "INVALID";
  payoutMicros?: string;
  /** First ten characters of a transaction hash. */
  tx?: string;
  how?: "unchallenged" | "timeout" | "dispute";
  phase?: "commit" | "reveal";
  /** Later quotes by the same agent on the same market. */
  repeats?: number;
  derived?: boolean;
};
export type RunSummary = { invariantsPassed: boolean; failures: number; markets: number; fills: number; agents: number; transactions: number; events: number; durationSeconds: number };
export type DemoRun = { schema: typeof RUN_SCHEMA; sample: boolean; note?: string; agents: RunAgent[]; events: RunEvent[]; summary: RunSummary };

const ROLE_IDS = new Set<string>(ROLES.map((r) => r.id));
const KINDS = new Set<string>(EVENT_KINDS);
const SHORT_ADDRESS = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const SHORT_HASH = /^0x[0-9a-fA-F]{8}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const DIGITS = /^\d{1,30}$/;

/** True when the text carries a URL, or a hex string long enough to be a full address or hash. */
export function looksUnsafe(text: string): boolean {
  return /:\/\//.test(text) || /0x[0-9a-fA-F]{11,}/.test(text) || /\bwww\./i.test(text);
}

export const shortAddress = (address: string): string | undefined =>
  /^0x[0-9a-fA-F]{40}$/.test(address) ? `${address.slice(0, 6)}…${address.slice(-4)}` : undefined;
export const shortHash = (hash: unknown): string | undefined =>
  typeof hash === "string" && /^0x[0-9a-fA-F]{16,}$/.test(hash) ? hash.slice(0, 10) : undefined;

function fail(message: string): never {
  throw new Error(`INVALID_RUN: ${message}`);
}
function check(ok: boolean, message: string): asserts ok {
  if (!ok) fail(message);
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

const EVENT_FIELDS = new Set(["kind", "agent", "t", "market", "pairs", "side", "quantity", "priceBps", "probabilityBps", "outcome", "payoutMicros", "tx", "how", "phase", "repeats", "derived"]);

/** Validates an untrusted value and returns it typed; throws `INVALID_RUN: ...` otherwise. */
export function parseRun(value: unknown): DemoRun {
  check(isRecord(value), "not an object");
  check(!looksUnsafe(JSON.stringify(value)), "contains a URL or a full address or hash");
  check(value.schema === RUN_SCHEMA, `schema is not ${RUN_SCHEMA}`);
  check(typeof value.sample === "boolean", "sample is not a boolean");
  check(Array.isArray(value.agents), "agents is not a list");
  const agents = value.agents.map((a: unknown, i: number): RunAgent => {
    check(isRecord(a), `agent ${i} is not an object`);
    check(typeof a.name === "string" && NAME.test(a.name), `agent ${i} has a bad name`);
    check(Array.isArray(a.roles) && a.roles.length > 0 && a.roles.every((r) => typeof r === "string" && ROLE_IDS.has(r)), `agent ${i} has a bad role`);
    check(typeof a.address === "string" && SHORT_ADDRESS.test(a.address), `agent ${i} address is not shortened`);
    return { name: a.name as string, roles: a.roles as RoleId[], address: a.address as string };
  });
  check(Array.isArray(value.events) && value.events.length > 0, "events is empty");
  let last = 0;
  const events = value.events.map((e: unknown, i: number): RunEvent => {
    check(isRecord(e), `event ${i} is not an object`);
    for (const key of Object.keys(e)) check(EVENT_FIELDS.has(key), `event ${i} has the unknown field ${key}`);
    check(typeof e.kind === "string" && KINDS.has(e.kind), `event ${i} has a bad kind`);
    check(typeof e.agent === "string" && (e.agent === "" || NAME.test(e.agent)), `event ${i} has a bad agent`);
    check(count(e.t) && e.t >= last, `event ${i} is out of order`);
    last = e.t as number;
    for (const key of ["market", "pairs", "quantity", "payoutMicros"]) check(e[key] === undefined || (typeof e[key] === "string" && DIGITS.test(e[key] as string)), `event ${i} ${key} is not a number string`);
    for (const key of ["priceBps", "probabilityBps", "repeats"]) check(e[key] === undefined || count(e[key]), `event ${i} ${key} is not a number`);
    check(e.side === undefined || e.side === "YES" || e.side === "NO", `event ${i} has a bad side`);
    check(e.outcome === undefined || e.outcome === "YES" || e.outcome === "NO" || e.outcome === "INVALID", `event ${i} has a bad outcome`);
    check(e.how === undefined || e.how === "unchallenged" || e.how === "timeout" || e.how === "dispute", `event ${i} has a bad how`);
    check(e.phase === undefined || e.phase === "commit" || e.phase === "reveal", `event ${i} has a bad phase`);
    check(e.tx === undefined || (typeof e.tx === "string" && SHORT_HASH.test(e.tx)), `event ${i} tx is not shortened`);
    check(e.derived === undefined || typeof e.derived === "boolean", `event ${i} derived is not a boolean`);
    return e as unknown as RunEvent;
  });
  const s = value.summary;
  check(isRecord(s), "summary is missing");
  check(typeof s.invariantsPassed === "boolean", "summary.invariantsPassed is not a boolean");
  for (const key of ["failures", "markets", "fills", "agents", "transactions", "events", "durationSeconds"]) check(count(s[key]), `summary.${key} is not a number`);
  check(value.note === undefined || typeof value.note === "string", "note is not text");
  const run: DemoRun = { schema: RUN_SCHEMA, sample: value.sample, agents, events, summary: s as unknown as RunSummary };
  if (typeof value.note === "string") run.note = value.note;
  return run;
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function elapsedLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
/** A price in basis points as a share price: 6150 is 0.615, 6000 is 0.60. */
export function priceLabel(bps: number): string {
  const text = (bps / 10000).toFixed(4).replace(/0+$/, "");
  return text.length - text.indexOf(".") - 1 < 2 ? (bps / 10000).toFixed(2) : text;
}
export function percentLabel(bps: number): string {
  return `${Number((bps / 100).toFixed(1))}%`;
}
/** Micro-units of bUSD (six decimals) as a two-decimal amount. */
export function busdLabel(micros: string): string {
  return (Number(micros) / 1_000_000).toFixed(2);
}
