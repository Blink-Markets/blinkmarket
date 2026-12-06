// Turns a fleet run directory into the run file the demo video renders (`video/src/demo/run.ts`).
//
//   node --import tsx video/scripts/demo-capture.ts <run-dir> [--out video/public/demo/run.json] [--secret-env NAME,NAME] [--since <ISO time>] [--max-gap <minutes>]
//
// <run-dir> is the fleet's `run/` directory: `logs/<agent>.jsonl` (one JSON event per line, as the
// reference agents print them) and `summary.json` (the report and invariants the fleet writes on exit).
//
// Mapping from the runtime's event names (`examples/agents/src/roles/*.ts`) to the video's steps.
// Only these names and only the listed fields are read; every other event and field is dropped.
//
//   market_created          marketId, maxPairs              -> created  (market, pairs)
//   open                    marketId                        -> opened
//   quote_posted            marketId, side, priceBps        -> quote    (first per agent and market; later ones count into `repeats`)
//   fill_sent               marketId, side, quantity, priceBps   held, then paired with the next `filled` of the same agent and market
//   filled                  marketId, digest, txHash        -> fill     (side, quantity, priceBps from fill_sent; tx = first 10 characters; a repeated digest is one fill)
//   forecast_submitted      marketId, probabilityBps        -> forecast
//   proposed                marketId, outcome               -> proposal, preceded by a derived `closed` step (see below)
//   finalize_unchallenged   marketId                        -> final    (how: unchallenged)
//   finalize_timeout        marketId                        -> final    (how: timeout)
//   finalize_dispute        marketId                        -> final    (how: dispute)
//   settle_round            marketId                        -> round
//   challenged              marketId                        -> challenge
//   committed / revealed    -                               -> vote     (phase: commit / reveal)
//   appealed                marketId                        -> appeal
//   redeemed                marketId, txHash, finalOutcome, payoutMicros -> redeemed (a redemption with `alreadyRedeemed` is not a step)
//
// The runtime logs no event when a market closes: it is time passing. The converter derives one
// `closed` step per market and places it at the first `proposed` event, the earliest moment the logs
// prove the market had closed (flagged `derived`, with no agent). Nothing else is invented.
//
// One run only. The fleet appends to `logs/*.jsonl`, so a directory reused for a second run holds
// both. The converter refuses (APPENDED_LOGS) an agent with more than one `started` event, two
// consecutive events more than 15 minutes apart (`--max-gap <minutes>` changes the limit, because a
// real testnet run has quiet stretches of an hour or more), and events outside the summary's `startedAt` and
// `stoppedAt` window when it has both (5 s of clock slack). `--since <ISO time>` drops earlier lines first.
//
// Actors. Only agents named in the summary's roster (`summary.agents[].name`) reach the output; a line
// whose agent is not on it is skipped and counted like a malformed line.
//
// Safety. The output has no keys, URLs, API keys or mnemonics: addresses are shortened to
// `0x1234…abcd`, hashes to their first ten characters, and `parseRun` refuses a file with a URL or a
// full address or hash. The input is refused (SECRET_IN_LOGS, naming the file and line, never the
// value) when a line contains a given secret literal (`--secret-env` names environment variables
// holding them), a field named like a secret with a value the fleet's logger did not mask, a value
// that is a bare mnemonic, or a URL with credentials or a key in its query.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ROLES, type RoleId } from "../src/roles.ts";
import { RUN_SCHEMA, parseRun, shortAddress, shortHash, type DemoRun, type EventKind, type RunAgent, type RunEvent } from "../src/demo/run.ts";

export class DemoCaptureError extends Error {
  constructor(readonly code: "SECRET_IN_LOGS" | "NO_EVENTS" | "BAD_SUMMARY" | "BAD_RUN_DIR" | "APPENDED_LOGS", message: string) {
    super(`${code}: ${message}`);
  }
}

/** The runtime event names this converter reads, and what each becomes. */
export const EVENT_MAP: Record<string, { step: EventKind | "(paired)"; reads: readonly string[] }> = {
  market_created: { step: "created", reads: ["marketId", "maxPairs"] },
  open: { step: "opened", reads: ["marketId"] },
  quote_posted: { step: "quote", reads: ["marketId", "side", "priceBps"] },
  fill_sent: { step: "(paired)", reads: ["marketId", "side", "quantity", "priceBps"] },
  filled: { step: "fill", reads: ["marketId", "digest", "txHash"] },
  forecast_submitted: { step: "forecast", reads: ["marketId", "probabilityBps"] },
  proposed: { step: "proposal", reads: ["marketId", "outcome"] },
  finalize_unchallenged: { step: "final", reads: ["marketId"] },
  finalize_timeout: { step: "final", reads: ["marketId"] },
  finalize_dispute: { step: "final", reads: ["marketId"] },
  settle_round: { step: "round", reads: ["marketId"] },
  challenged: { step: "challenge", reads: ["marketId"] },
  committed: { step: "vote", reads: [] },
  revealed: { step: "vote", reads: [] },
  appealed: { step: "appeal", reads: ["marketId"] },
  redeemed: { step: "redeemed", reads: ["marketId", "txHash", "finalOutcome", "payoutMicros", "alreadyRedeemed"] },
};

const SECRET_KEY = /private[-_]?key|secret|mnemonic|seed[-_]?phrase|api[-_]?key|password|passphrase|authorization|bearer/i;
const CREDENTIALED_URL = /:\/\/[^\s/@:]*:[^\s/@]*@/;
const KEY_IN_QUERY = /[?&](?:api[-_]?key|key|token|secret|access[-_]?token)=/i;
const WORDS = /^[a-z]{3,8}(?: [a-z]{3,8})*$/;
const isMnemonic = (value: string): boolean => WORDS.test(value) && [12, 15, 18, 21, 24].includes(value.split(" ").length);
/** True for a value the fleet's logger already masked: nothing but `[redacted]` and punctuation is left. */
const masked = (value: unknown): boolean => value === "" || value === null || value === false || (typeof value === "string" && value.replace(/\[redacted\]/g, "").replace(/[^A-Za-z0-9]/g, "") === "");
const MIN_SECRET_LENGTH = 8;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const KNOWN_ROLES = new Set<string>(ROLES.map((r) => r.id));

type Raw = { ts: number; agent: string; event: string; fields: Record<string, unknown>; order: number };

/** Why a parsed line looks like it carries a secret, or null. The reason never contains the value. */
function secretReason(value: unknown, depth = 0): string | null {
  if (depth > 6) return null;
  if (typeof value === "string") {
    if (isMnemonic(value)) return "a value that is a bare mnemonic";
    if (CREDENTIALED_URL.test(value)) return "a URL with credentials";
    if (KEY_IN_QUERY.test(value)) return "a URL with a key in its query";
    return null;
  }
  if (Array.isArray(value)) return value.map((v) => secretReason(v, depth + 1)).find((r) => r !== null) ?? null;
  if (typeof value === "object" && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      if (SECRET_KEY.test(key) && !masked(inner)) return `a field named like a secret (${key})`;
      const reason = secretReason(inner, depth + 1);
      if (reason !== null) return reason;
    }
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): string | undefined => (typeof value === "string" || typeof value === "number") && /^\d{1,12}$/.test(String(value)) ? String(value) : undefined;
const digits = (value: unknown): string | undefined => (typeof value === "string" || typeof value === "number") && /^\d{1,30}$/.test(String(value)) ? String(value) : undefined;
const bps = (value: unknown): number | undefined => { const text = typeof value === "string" || typeof value === "number" ? String(value) : ""; return /^\d{1,6}$/.test(text) ? Number(text) : undefined; };
const side = (value: unknown): "YES" | "NO" | undefined => (value === "YES" || value === "NO" ? value : undefined);
const outcome = (value: unknown): "YES" | "NO" | "INVALID" | undefined => (value === "YES" || value === "NO" || value === "INVALID" ? value : undefined);

function step(kind: EventKind, agent: string, t: number, extra: Record<string, unknown> = {}): RunEvent {
  const event: Record<string, unknown> = { kind, agent, t };
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) event[key] = value;
  return event as unknown as RunEvent;
}

export type ConvertInput = {
  logs: Record<string, string>;
  summary: unknown;
  secrets?: readonly string[];
  /** Milliseconds since the epoch: lines before it are dropped (after the secret scan). */
  since?: number | undefined;
  /** The longest quiet stretch allowed inside one run, in minutes (default 15). */
  maxGapMinutes?: number | undefined;
};

/** The default longest quiet stretch inside one run; a longer one means two runs share the logs unless `--max-gap` says otherwise. */
const DEFAULT_MAX_GAP_MINUTES = 15;
const WINDOW_SLACK_SECONDS = 5;

/** The names the summary lists, usable or not for the roster; an event whose agent is not among them is skipped. */
const rosterNames = (summary: unknown): Set<string> =>
  new Set(isRecord(summary) && Array.isArray(summary.agents) ? summary.agents.flatMap((a) => (isRecord(a) && typeof a.name === "string" ? [a.name] : [])) : []);

export function convertRun({ logs, summary, secrets = [], since, maxGapMinutes = DEFAULT_MAX_GAP_MINUTES }: ConvertInput): { run: DemoRun; skippedLines: number } {
  if (!isRecord(summary) || !isRecord(summary.invariants) || typeof summary.invariants.ok !== "boolean")
    throw new DemoCaptureError("BAD_SUMMARY", "summary.json has no invariants result, so the run did not finish");
  const roster = rosterNames(summary);
  const literals = secrets.filter((s) => s.length >= MIN_SECRET_LENGTH);
  const raws: Raw[] = [];
  let skippedLines = 0;
  let order = 0;
  for (const [file, text] of Object.entries(logs).sort(([a], [b]) => a.localeCompare(b))) {
    const lines = text.split("\n");
    for (const [index, lineText] of lines.entries()) {
      if (lineText.trim() === "") continue;
      const where = `${file}:${index + 1}`;
      if (literals.some((s) => lineText.includes(s))) throw new DemoCaptureError("SECRET_IN_LOGS", `${where} contains a given secret value`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(lineText);
      } catch {
        skippedLines += 1;
        continue;
      }
      if (!isRecord(parsed)) { skippedLines += 1; continue; }
      const reason = secretReason(parsed);
      if (reason !== null) throw new DemoCaptureError("SECRET_IN_LOGS", `${where} has ${reason}`);
      const time = typeof parsed.ts === "string" ? Date.parse(parsed.ts) : Number.NaN;
      if (!Number.isFinite(time) || typeof parsed.event !== "string") { skippedLines += 1; continue; }
      const { ts: _ts, agent, event, ...fields } = parsed;
      if (since !== undefined && time < since) continue;
      const actor = typeof agent === "string" && NAME.test(agent) ? agent : basename(file, ".jsonl");
      if (!roster.has(actor)) { skippedLines += 1; continue; }
      raws.push({ ts: time, agent: actor, event, fields, order: order++ });
    }
  }
  if (raws.length === 0) throw new DemoCaptureError("NO_EVENTS", "the logs have no usable event line");
  raws.sort((a, b) => a.ts - b.ts || a.order - b.order);
  const start = raws[0]!.ts;
  assertOneRun(raws, summary, maxGapMinutes * 60);

  const events: RunEvent[] = [];
  const quoteAt = new Map<string, number>();
  const pending = new Map<string, { side: "YES" | "NO" | undefined; quantity: string | undefined; priceBps: number | undefined }>();
  const digests = new Set<string>();
  const closed = new Set<string>();
  for (const raw of raws) {
    const { agent, event, fields } = raw;
    const t = Math.round((raw.ts - start) / 100) / 10;
    const market = id(fields.marketId);
    const key = `${agent}|${market ?? ""}`;
    switch (event) {
      case "market_created":
        if (market !== undefined) events.push(step("created", agent, t, { market, pairs: digits(fields.maxPairs) }));
        break;
      case "open":
        if (market !== undefined) events.push(step("opened", agent, t, { market }));
        break;
      case "quote_posted": {
        if (market === undefined) break;
        const seen = quoteAt.get(key);
        if (seen !== undefined) events[seen]!.repeats = (events[seen]!.repeats ?? 0) + 1;
        else {
          quoteAt.set(key, events.length);
          events.push(step("quote", agent, t, { market, side: side(fields.side), priceBps: bps(fields.priceBps) }));
        }
        break;
      }
      case "fill_sent":
        pending.set(key, { side: side(fields.side), quantity: digits(fields.quantity), priceBps: bps(fields.priceBps) });
        break;
      case "filled": {
        if (market === undefined) break;
        const digest = typeof fields.digest === "string" ? fields.digest : undefined;
        if (digest !== undefined) {
          if (digests.has(digest)) break;
          digests.add(digest);
        }
        const sent = pending.get(key);
        pending.delete(key);
        events.push(step("fill", agent, t, { market, side: sent?.side, quantity: sent?.quantity, priceBps: sent?.priceBps, tx: shortHash(fields.txHash) }));
        break;
      }
      case "forecast_submitted":
        if (market !== undefined) events.push(step("forecast", agent, t, { market, probabilityBps: bps(fields.probabilityBps) }));
        break;
      case "proposed":
        if (market === undefined) break;
        if (!closed.has(market)) {
          closed.add(market);
          events.push(step("closed", "", t, { market, derived: true }));
        }
        events.push(step("proposal", agent, t, { market, outcome: outcome(fields.outcome) }));
        break;
      case "finalize_unchallenged":
      case "finalize_timeout":
      case "finalize_dispute":
        if (market !== undefined) events.push(step("final", agent, t, { market, how: event === "finalize_unchallenged" ? "unchallenged" : event === "finalize_timeout" ? "timeout" : "dispute" }));
        break;
      case "settle_round":
        if (market !== undefined) events.push(step("round", agent, t, { market }));
        break;
      case "challenged":
        if (market !== undefined) events.push(step("challenge", agent, t, { market }));
        break;
      case "committed":
      case "revealed":
        events.push(step("vote", agent, t, { phase: event === "committed" ? "commit" : "reveal" }));
        break;
      case "appealed":
        if (market !== undefined) events.push(step("appeal", agent, t, { market }));
        break;
      case "redeemed":
        if (market === undefined || fields.alreadyRedeemed === true) break;
        events.push(step("redeemed", agent, t, { market, outcome: outcome(fields.finalOutcome), payoutMicros: digits(fields.payoutMicros), tx: shortHash(fields.txHash) }));
        break;
      default:
        break;
    }
  }
  if (events.length === 0) throw new DemoCaptureError("NO_EVENTS", "the logs have none of the events the video shows");

  const agents = rosterOf(summary, raws);
  const totals = isRecord(summary.totals) ? summary.totals : {};
  const counts = isRecord(totals.counts) ? totals.counts : {};
  const facts = isRecord(summary.invariants.facts) ? summary.invariants.facts : {};
  const num = (value: unknown, fallback: number): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback);
  const stopped = typeof summary.stoppedAt === "string" ? Date.parse(summary.stoppedAt) : Number.NaN;
  const lastT = events.at(-1)!.t;
  const run: DemoRun = {
    schema: RUN_SCHEMA,
    sample: false,
    agents,
    events,
    summary: {
      invariantsPassed: summary.invariants.ok,
      failures: Array.isArray(summary.invariants.failures) ? summary.invariants.failures.length : summary.invariants.ok ? 0 : 1,
      markets: num(facts.markets, new Set(events.filter((e) => e.kind === "created").map((e) => e.market)).size),
      fills: num(counts.filled, events.filter((e) => e.kind === "fill").length),
      agents: agents.length,
      transactions: num(totals.tx, events.filter((e) => e.tx !== undefined).length),
      events: num(totals.events, raws.length),
      durationSeconds: Number.isFinite(stopped) ? Math.max(lastT, Math.round((stopped - start) / 1000)) : Math.ceil(lastT),
    },
  };
  return { run, skippedLines };
}

/** Refuses logs that hold more than one run: see the header. The message names the agent or time, never a value from a line. */
function assertOneRun(raws: readonly Raw[], summary: unknown, maxGapSeconds: number): void {
  const started = new Map<string, number>();
  for (const raw of raws) if (raw.event === "started") started.set(raw.agent, (started.get(raw.agent) ?? 0) + 1);
  for (const [agent, n] of started)
    if (n > 1) throw new DemoCaptureError("APPENDED_LOGS", `${agent} has ${n} started events, so the logs hold more than one run; use --since to pick the run`);
  for (let i = 1; i < raws.length; i++) {
    const gap = (raws[i]!.ts - raws[i - 1]!.ts) / 1000;
    if (gap > maxGapSeconds) throw new DemoCaptureError("APPENDED_LOGS", `the logs have a gap of ${Math.round(gap / 60)} minutes at ${new Date(raws[i - 1]!.ts).toISOString()}, so they hold more than one run; use --since to pick the run, or --max-gap <minutes> if the run really was quiet that long`);
  }
  if (!isRecord(summary) || typeof summary.startedAt !== "string" || typeof summary.stoppedAt !== "string") return;
  const from = Date.parse(summary.startedAt), to = Date.parse(summary.stoppedAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return;
  const outside = raws.find((r) => r.ts < from - WINDOW_SLACK_SECONDS * 1000 || r.ts > to + WINDOW_SLACK_SECONDS * 1000);
  if (outside !== undefined) throw new DemoCaptureError("APPENDED_LOGS", `an event at ${new Date(outside.ts).toISOString()} is outside the summary's start and stop times, so the logs hold more than one run; use --since to pick the run`);
}

/** The roster from the summary's agents: wallet shortened, roles limited to the ones the video draws. */
function rosterOf(summary: Record<string, unknown>, raws: readonly Raw[]): RunAgent[] {
  const listed = Array.isArray(summary.agents) ? summary.agents : [];
  const known = new Set(raws.map((r) => r.agent));
  const agents: RunAgent[] = [];
  for (const entry of listed) {
    if (!isRecord(entry) || typeof entry.name !== "string" || !NAME.test(entry.name)) throw new DemoCaptureError("BAD_SUMMARY", "summary.json has an agent without a usable name");
    const address = typeof entry.address === "string" ? shortAddress(entry.address) : undefined;
    if (address === undefined) throw new DemoCaptureError("BAD_SUMMARY", `summary.json has no wallet address for ${entry.name}`);
    const roles = (Array.isArray(entry.roles) ? entry.roles : []).filter((r): r is RoleId => typeof r === "string" && KNOWN_ROLES.has(r));
    if (roles.length > 0) agents.push({ name: entry.name, roles, address });
  }
  if (agents.length === 0) throw new DemoCaptureError("BAD_SUMMARY", `summary.json lists no agent with a role the video knows (${known.size} agents in the logs)`);
  return agents;
}

/** Reads `<dir>/logs/*.jsonl` and `<dir>/summary.json`. */
export async function captureFromDir(dir: string, secrets: readonly string[], since?: number, maxGapMinutes?: number): Promise<{ run: DemoRun; skippedLines: number }> {
  let names: string[];
  try {
    names = (await readdir(join(dir, "logs"))).filter((n) => n.endsWith(".jsonl"));
  } catch {
    throw new DemoCaptureError("BAD_RUN_DIR", "no logs directory in the run directory");
  }
  const logs: Record<string, string> = {};
  for (const name of names) logs[name.replace(/\.jsonl$/, "")] = await readFile(join(dir, "logs", name), "utf8");
  let summary: unknown;
  try {
    summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
  } catch {
    throw new DemoCaptureError("BAD_SUMMARY", "summary.json is missing or is not JSON");
  }
  return convertRun({ logs, summary, secrets, since, maxGapMinutes });
}

const DEFAULT_SECRET_ENV = ["BLINK_FLEET_MNEMONIC", "BLINK_FLEET_FUNDER_KEY", "BLINK_FLEET_RPC_URL"];

async function main(argv: readonly string[]): Promise<void> {
  const args = [...argv];
  const take = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    if (at === -1) return undefined;
    const [, value] = args.splice(at, 2);
    if (value === undefined || value.startsWith("--")) throw new DemoCaptureError("BAD_RUN_DIR", `${flag} needs a value`);
    return value;
  };
  const out = resolve(take("--out") ?? join(dirname(fileURLToPath(import.meta.url)), "..", "public", "demo", "run.json"));
  const envNames = (take("--secret-env") ?? DEFAULT_SECRET_ENV.join(",")).split(",").filter(Boolean);
  const sinceText = take("--since");
  const since = sinceText === undefined ? undefined : Date.parse(sinceText);
  if (since !== undefined && !Number.isFinite(since)) throw new DemoCaptureError("BAD_RUN_DIR", "--since needs an ISO time such as 2030-01-01T10:00:00Z");
  const gapText = take("--max-gap");
  const maxGapMinutes = gapText === undefined ? undefined : /^\d+(\.\d+)?$/.test(gapText) ? Number(gapText) : Number.NaN;
  if (maxGapMinutes !== undefined && !(Number.isFinite(maxGapMinutes) && maxGapMinutes > 0)) throw new DemoCaptureError("BAD_RUN_DIR", "--max-gap needs a positive number of minutes, such as 90");
  const dir = args[0];
  if (dir === undefined) throw new DemoCaptureError("BAD_RUN_DIR", "usage: demo-capture.ts <run-dir> [--out <file>] [--secret-env NAME,NAME] [--since <ISO time>] [--max-gap <minutes>]");
  const secrets = envNames.flatMap((name) => (process.env[name] ? [process.env[name]!] : []));
  if (secrets.length === 0) console.error(`warning: none of the --secret-env variables is set (${envNames.join(", ")}), so the scan cannot match literal secret values; the field whitelist and shortening still apply`);
  const { run, skippedLines } = await captureFromDir(resolve(dir), secrets, since, maxGapMinutes);
  // Written only after the same validation the composition applies.
  const text = JSON.stringify(parseRun(JSON.parse(JSON.stringify(run))), null, 2) + "\n";
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  console.log(`wrote ${out}: ${run.events.length} steps, ${run.agents.length} agents, ${run.summary.durationSeconds} s of run time, ${skippedLines} unusable lines skipped`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "DEMO_CAPTURE_FAILED");
    process.exit(1);
  });
}
