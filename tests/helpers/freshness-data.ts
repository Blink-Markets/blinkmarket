import { keccak256 } from "viem";
import type { ContentStore, ForecastStore } from "../../packages/ports/src/index.ts";
import { NO_CONTENT_HASH } from "../../packages/schemas/src/index.ts";
import { inviteAgent } from "./database.ts";
import {
  DEPLOYMENT,
  MARKETS,
  type ForecastFixture,
} from "./forecast-fixture.ts";

export const DAY = 86_400;
export const hash = (c: string) => "0x" + c.repeat(64);
const encoder = new TextEncoder();
export const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value));

/** The forecaster of index i: an address and the fixture agent that signs for it. */
export const forecasterAddress = (i: number) => "0x" + (0xa0 + i).toString(16).repeat(20);
const agentCache = new WeakMap<ForecastFixture, Map<number, Awaited<ReturnType<typeof inviteAgent>>>>();
/** One keyed agent per forecaster index, made on first use (an answer is unique per window and agent). */
export async function forecasterAgent(fx: ForecastFixture, i: number) {
  let agents = agentCache.get(fx);
  if (!agents) agentCache.set(fx, (agents = new Map()));
  let agent = agents.get(i);
  if (!agent) {
    agent = await inviteAgent(fx.t, { name: "freshness-" + i, scopes: ["forecast:write"] });
    agents.set(i, agent);
  }
  return agent;
}

/** A content store in memory that counts what the reader asks of it. */
export function memoryContent() {
  const objects = new Map<string, Uint8Array>();
  const counts = { lookups: 0, reads: 0, bytesRead: 0, largestLimit: 0 };
  const control: { failWith: Error | null; failFor: Set<string> } = {
    failWith: null,
    failFor: new Set(),
  };
  const store: Pick<ContentStore, "getUpTo"> = {
    async getUpTo(contentHash, maxBytes) {
      counts.lookups++;
      counts.largestLimit = Math.max(counts.largestLimit, maxBytes);
      if (control.failWith && (control.failFor.size === 0 || control.failFor.has(contentHash)))
        throw control.failWith;
      const bytes = objects.get(contentHash);
      if (!bytes) return null;
      const object = {
        hash: contentHash,
        size: bytes.length,
        mediaType: "application/json" as const,
      };
      if (bytes.length > maxBytes) return { object, bytes: null };
      counts.reads++;
      counts.bytesRead += bytes.length;
      return { object, bytes };
    },
  };
  return {
    store,
    counts,
    control,
    read: (contentHash: string) => objects.get(contentHash),
    /** Stores the bytes and returns the hash an answer signs. */
    put(bytes: Uint8Array) {
      const key = keccak256(bytes);
      objects.set(key, bytes);
      return key;
    },
    reset() {
      counts.lookups = 0;
      counts.reads = 0;
      counts.bytesRead = 0;
      counts.largestLimit = 0;
    },
  };
}
export type MemoryContent = ReturnType<typeof memoryContent>;

/** Counts the calls made to a forecast store, by method. */
export function countingStore(store: ForecastStore) {
  const calls: Record<string, number> = {};
  const lastArgs: Record<string, unknown[]> = {};
  const wrapped = new Proxy(store, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (typeof value !== "function" || typeof name !== "string") return value;
      return (...args: unknown[]) => {
        calls[name] = (calls[name] ?? 0) + 1;
        lastArgs[name] = args;
        return value.apply(target, args);
      };
    },
  });
  return {
    store: wrapped,
    calls,
    lastArgs,
    total: () => Object.values(calls).reduce((a, b) => a + b, 0),
    reset: () => {
      for (const key of Object.keys(calls)) delete calls[key];
    },
  };
}

type NoteOptions = {
  forecaster: string;
  scheduledAt: number;
  horizon?: 0 | 1;
  marketId?: string;
  markets?: string;
  kind?: "analysis" | "carry_forward";
  salt: string;
  /** Sources this note reports as CHANGED (newer observations first is not required). */
  changed?: string[];
  /** Extra filler items (UNCHANGED) of this many characters of text each, to make the note large. */
  fill?: { items: number; urlChars: number; noteChars: number; summaryChars: number };
};
/** A valid forecast note whose observations lie inside the window's lookback and before the answer arrives. */
export function noteBytes(o: NoteOptions) {
  const checkedAt = o.scheduledAt - 1790;
  const item = (status: "CHANGED" | "UNCHANGED", url: string, i: number, note = "") => ({
    url,
    status,
    since: status === "CHANGED" ? o.scheduledAt - DAY : null,
    observedAt: o.scheduledAt - 1800 + i,
    fingerprint: hash("f"),
    snapshot: null,
    note,
  });
  const evidence = (o.changed ?? []).map((url, i) => item("CHANGED", url, i));
  if (o.fill)
    for (let i = 0; i < o.fill.items; i++)
      evidence.push(
        item(
          "UNCHANGED",
          ("https://filler.example/" + o.salt.slice(2, 10) + "/" + i + "/").padEnd(o.fill.urlChars, "p"),
          evidence.length,
          "€".repeat(o.fill.noteChars),
        ),
      );
  return bytesOf({
    schema: "blink.forecast-note/0.1",
    kind: o.kind ?? "analysis",
    marketId: o.marketId ?? "1",
    markets: o.markets ?? MARKETS,
    forecaster: o.forecaster,
    horizon: o.horizon ?? 0,
    scheduledAt: o.scheduledAt,
    salt: o.salt,
    checkedAt,
    prior: { digest: hash("d") },
    summary: "s".repeat(o.fill?.summaryChars ?? 10),
    evidence,
    detail: null,
  });
}
let saltCounter = 0;
export const freshSalt = () => "0x" + (++saltCounter).toString(16).padStart(64, "0");

export type SeedAnswer = {
  /** Forecaster index (see forecasterAddress). */
  who: number;
  /** The contentHash the answer signs; default NO_CONTENT_HASH. */
  hash?: string;
  withdrawn?: boolean;
};
export type SeedWindow = {
  marketId?: number;
  /** Seconds from the database origin (negative: in the past, so the window is closed). */
  deadlineIn: number;
  horizon?: 0 | 1;
  answers?: SeedAnswer[];
};

/** Writes windows and answers as the schema owner, so no clock juggling or signing is needed. */
export async function seed(fx: ForecastFixture, windows: SeedWindow[]) {
  const made: { id: string; scheduledAt: number; horizon: 0 | 1; marketId: number }[] = [];
  for (const w of windows) {
    const added = await fx.addWindow(w.deadlineIn, {
      marketId: w.marketId ?? 1,
      horizon: w.horizon ?? 0,
    });
    made.push({ id: added.id, scheduledAt: added.scheduledAt, horizon: added.horizon, marketId: added.marketId });
    for (const a of w.answers ?? []) {
      const agent = await forecasterAgent(fx, a.who);
      const submissionId = crypto.randomUUID();
      await fx.asOwner(async () => {
        await fx.t.db.query(
          `INSERT INTO forecasts.submissions(id,window_id,agent_id,operator_id,key_id,forecaster_address,digest,signature,
             content_hash,verified_block,probability_bps,received_at)
           VALUES($1,$2,$3,$4,$5,decode($6,'hex'),decode($7,'hex'),'0x00',decode($8,'hex'),1,$9,
             (SELECT deadline FROM forecasts.windows WHERE id=$2)-interval '5 minutes')`,
          [
            submissionId,
            added.id,
            agent.agentId,
            agent.operatorId,
            agent.keyId,
            forecasterAddress(a.who).slice(2),
            [...crypto.getRandomValues(new Uint8Array(32))]
              .map((b) => b.toString(16).padStart(2, "0"))
              .join(""),
            (a.hash ?? NO_CONTENT_HASH).slice(2),
            // Different answers per forecaster, so the consensus is not a plain constant.
            1000 + ((a.who * 700 + Math.abs(w.deadlineIn % 7)) % 8000),
          ],
        );
        if (a.withdrawn)
          await fx.t.db.query(
            `INSERT INTO forecasts.annotations(id,submission_id,kind,reason,actor)
             VALUES($1,$2,'WITHDRAWN','Withdrawn by the forecaster',$3)`,
            [crypto.randomUUID(), submissionId, forecasterAddress(a.who)],
          );
      });
    }
  }
  return made;
}

export const DEPLOYMENT_ID = DEPLOYMENT;
