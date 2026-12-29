// One reference agent process. It knows only its key, the API URL, the RPC URL, a world file and
// its name; it reaches the platform through the public API, `@blink/client` and the contracts.
//
//   BLINK_AGENT_NAME=trader-1 BLINK_AGENT_ROLES=trader BLINK_API_URL=http://127.0.0.1:3001 \
//   BLINK_RPC_URL=http://127.0.0.1:8545 BLINK_AGENT_KEY=0x... BLINK_WORLD=world.json \
//   BLINK_AGENT_STATE_DIR=./state node --import tsx examples/agents/src/main.ts
//
// The RPC is a node on this machine by default; BLINK_RPC_ALLOW_REMOTE=1 accepts a remote HTTPS node
// (a deployed generation). Transactions are signed in this process: the node sees only signed
// transactions and reads, and an RPC URL with a provider key is never logged.
//
// BLINK_FORECAST_HEARTBEAT_HOURS (optional, default 336, that is 14 days) is how long the forecaster
// goes without a new analysis of a market when none of its sources changed.
//
// BLINK_SOURCE_FETCHER (optional, `fixture` or `https`, default `fixture`) is how the forecaster reads a source
// page: from the files its world file lists, or, with `https`, from the real URL through `httpsFetcher` with its
// defaults. With `https` the process makes requests outside the API: read "Where the pages come from" in
// examples/agents/README.md first. The process stops at start with PROXY_CONFIGURED if a proxy variable is set.
//
// BLINK_JUROR_MIN_CLAIM_BUSD (optional, default minRoleStake / 100: 1 on p2-alpha-1) is the least, in whole units of the collateral, that the juror claims while the reward
// stream runs; once the stream has ended it claims whatever is left.
// BLINK_JUROR_STAKE (optional, default 10) is what a juror stakes, in whole shares of the vault; a restarted agent tops its
// stake up to it, and one that has stake but not the funds goes on without the top-up. On a deployment with a vault no agent
// claims from a faucet: it needs the vault's asset (INSUFFICIENT_FUNDS says how much; the maker's working balance and the
// bonds come on top, and each role names its own), and it deposits what it holds of it at every start. On p2-alpha-1 it
// claims, and a juror stakes its whole BlinkToken balance.
//
// BLINK_AGENT_TICK_MS (optional, default 2000, from 500 to 3600000) is the pause between rounds of ticks;
// raise it on a remote testnet to stay under the API and RPC rate limits.
//
// BLINK_LOG_BLOCK_RANGE (optional, 1 to 100000, default 200) is the most blocks one event read asks the node for (the
// public Base Sepolia endpoint refuses more than 200, a free provider tier may allow 10), BLINK_LOG_CHUNKS_PER_TICK
// (optional, 1 to 1000, default 20) the most chunks one role tick reads, BLINK_LOG_CONFIRMATIONS (optional, 0 to 1000,
// default 3) how many of the newest blocks an event read leaves unread, and BLINK_LOG_FROM_BLOCK (optional) the block
// the event reads of a state with no recorded start begin at. See "Reading events" in examples/agents/README.md.
//
// BLINK_TRADE_EDGE_BPS (optional, 1 to 9999, default 500) and BLINK_TRADE_GAIN_BPS (optional, 1 to 1000000, default 2000) are
// when the trader enters and leaves. See "trader" in examples/agents/README.md.
//
// SIGTERM (or SIGINT) stops it after the tick that is running.
import { pathToFileURL } from "node:url";
import {
  DEFAULT_HEARTBEAT_HOURS,
  createContext,
  loadAgentEnv,
  type AgentContext,
  type AgentEnv,
  type RoleName,
  type SourceFetcherName,
} from "./lib/env.ts";
import { fixtureFetcher, httpsFetcher } from "./lib/fetcher.ts";
import { createLogger } from "./lib/log.ts";
import { runAgent, type RoleTick } from "./lib/loop.ts";
import { fixtureModel } from "./lib/model.ts";
import { onboard } from "./lib/session.ts";
import { loadWorld, type World } from "./lib/world.ts";
import { challenger } from "./roles/challenger.ts";
import { juror } from "./roles/juror.ts";
import { keeper } from "./roles/keeper.ts";
import { proposer } from "./roles/proposer.ts";
import { creator } from "./roles/creator.ts";
import { forecaster } from "./roles/forecaster.ts";
import { maker, makerStop } from "./roles/maker.ts";
import { trader } from "./roles/trader.ts";

/** The pause between rounds of ticks unless BLINK_AGENT_TICK_MS sets another. */
const TICK_MS = 2000;

/** The loop period of this process: BLINK_AGENT_TICK_MS when it was set, `TICK_MS` otherwise. */
export function tickMsOf(env: AgentEnv): number {
  return env.tickMs ?? TICK_MS;
}

/** The tick of each role. A role without one here has no reference agent yet and is only onboarded. */
export const ROLE_TICKS: Partial<Record<RoleName, RoleTick>> = {
  creator,
  maker,
  trader,
  forecaster,
  proposer,
  challenger,
  juror,
  keeper,
};

/** What a role does once after the last tick, when the process is stopped. */
export const ROLE_STOPS: Partial<Record<RoleName, (ctx: AgentContext) => Promise<void>>> = { maker: makerStop };

/**
 * What the process is given besides its key and URLs: the model, the way it reads a source and the
 * forecaster's staleness limit. Sources are read from the world file's fixtures, and the process
 * never fetches from the network, unless the operator sets BLINK_SOURCE_FETCHER=https: then it is
 * `httpsFetcher` with its defaults (no option is passed, so the proxy refusal and the address
 * checks stay on). A proxy variable makes `httpsFetcher` throw `PROXY_CONFIGURED` here, at start.
 */
export function agentParts(env: AgentEnv, world: World) {
  const sourceFetcher: SourceFetcherName = env.sourceFetcher ?? "fixture";
  return {
    model: fixtureModel(world, env.name),
    fetcher: sourceFetcher === "https" ? httpsFetcher() : fixtureFetcher(world),
    heartbeatSeconds: env.heartbeatSeconds ?? DEFAULT_HEARTBEAT_HOURS * 3600,
    sourceFetcher,
  };
}

async function main() {
  const env = await loadAgentEnv(process.env);
  const log = createLogger(env.name, [env.key]);
  const world = await loadWorld(env.worldPath);
  // Built before anything else is touched: a refusal of the fetcher (PROXY_CONFIGURED) stops the process here.
  const { sourceFetcher, ...parts } = agentParts(env, world);
  // Once, and without a URL: which of the two ways of reading a source page is in use.
  log("source_fetcher", { fetcher: sourceFetcher });
  const ctx = await createContext(env, { ...parts, log });
  await onboard(ctx);
  const ticks = ctx.roles.flatMap((role) => ROLE_TICKS[role] ?? []);
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
  log("started", { roles: ctx.roles, ticks: ticks.length });
  await runAgent(ctx, ticks, { tickMs: tickMsOf(env), signal: stop.signal });
  for (const role of ctx.roles) await ROLE_STOPS[role]?.(ctx);
  log("stopped");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    // A code, never the message of an arbitrary error: it could name a secret.
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,}(:[A-Za-z0-9_]+)?/.exec(error.message);
    console.error(JSON.stringify({ event: "fatal", code: code ? code[0] : "AGENT_FAILED" }));
    process.exitCode = 1;
  }
}
