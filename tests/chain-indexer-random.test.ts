// The chain indexer against random histories: blocks, reorgs, returns to a dropped branch, a provider that refuses,
// repeats or answers from a node that is behind, a database that fails, restarts and a second indexer that takes over.
// Whatever happened, the database holds the state at the block its cursor names, and the indexer comes back to the head.
// Three kinds of wrong answers of a provider are left out, because the indexer cannot notice them: see `start`.
// The seed is fixed, so a run is repeatable; a failure prints the seed and the shrunk history. To look further (with
// fewer runs than the default, the last assertions may fail: too little has happened by then):
// INDEXER_SEED=7 INDEXER_RUNS=2000 node --import tsx --test tests/chain-indexer-random.test.ts
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as fc from "fast-check";
import type { Pool } from "pg";
import { postgresProtocolIndexStore } from "../packages/adapters/src/protocol-index-store.ts";
import { createChainIndexer } from "../packages/application/src/chain-indexer.ts";
import {
  applyProtocolEvents,
  foldProtocolEvents,
  projectionChanges,
  type ProtocolEvent,
  type ProtocolProjection,
} from "../packages/domain/src/protocol-reducer.ts";
import type { ChainIndexStore, ChainLogReader } from "../packages/ports/src/index.ts";
import { createTestDatabase, type TestDatabase } from "./helpers/database.ts";
import {
  FakeChain,
  MAKER,
  MARKET_ADDRESS,
  TAKER,
  hashOf,
  marketCreated,
  quoteCancelled,
  quoteFilled,
  type NewEvent,
} from "./helpers/fake-chain.ts";
import { seedProtocolDeployment } from "./helpers/protocol-index.ts";

const SEED = Number(process.env.INDEXER_SEED ?? 20270101);
const RUNS = Number(process.env.INDEXER_RUNS ?? 120);
const BASELINE = 9n;
const LEASE_SECONDS = 30;

// ---- what happens on the chain -----------------------------------------------------------------

const nth = <T>(all: Iterable<T>, n: number): T | undefined => {
  const list = [...all];
  return list[n % list.length];
};
const who = (n: number) => (n % 2 ? TAKER : MAKER);
const digit = (n: number, size: number) => String(n % size);

/** Each gives an event that the contracts could emit after `p`, or null when it could not be. In the order of a market's life. */
const happenings = {
  MarketCreated: (p, n) => {
    const created = marketCreated(p.markets.size + 1);
    return { ...created, args: { ...created.args, closeAt: String(5000 + n) } };
  },
  MarketOpened: (p, n) => {
    const market = nth(
      [...p.markets.values()].filter((m) => m.state === "PENDING"),
      n,
    );
    return market ? { name: "MarketOpened", args: { marketId: market.marketId, openAt: String(1020 + n) } } : null;
  },
  MakerDeposited: (_, n) => ({ name: "MakerDeposited", args: { maker: who(n), amount: String((n + 10) * 1_000_000) } }),
  QuoteFilled: (p, n) => {
    const market = nth(
      [...p.markets.values()].filter((m) => m.state === "OPEN"),
      n,
    );
    const fill = quoteFilled(n % 16, {
      marketId: Number(market?.marketId),
      quantity: BigInt((n % 5) + 1),
      priceBps: 1000 + (n % 8000),
      side: n % 2 ? 1 : 0,
    });
    const affordable = BigInt(p.makers.get(MAKER)?.freeMicros ?? "0") >= BigInt(fill.args.makerCost as string);
    return market && affordable && !p.digests.has(fill.args.digest as string) ? fill : null;
  },
  QuoteCancelled: (p, n) => (p.digests.get(hashOf(0x900 + (n % 16))) === "CONSUMED" ? null : quoteCancelled(n % 16)),
  MakerEpochIncremented: (p, n) => ({
    name: "MakerEpochIncremented",
    args: { maker: who(n), epoch: String(BigInt(p.makers.get(who(n))?.epoch ?? "0") + 1n) },
  }),
  Proposed: (p, n) => {
    const market = nth(
      [...p.markets.values()].filter((m) => m.state === "OPEN" && !p.proposals.has(m.marketId)),
      n,
    );
    return market
      ? {
          contract: "RESOLUTION",
          name: "Proposed",
          args: {
            id: market.marketId,
            proposer: who(n),
            outcome: digit(n, 2),
            bond: String(n + 1),
            challengeEnd: "1100",
            evidenceHash: hashOf(0x800),
            evidenceURI: `ipfs://${n}`,
          },
        }
      : null;
  },
  DisputeOpened: (p, n) => {
    const disputed = new Set([...p.disputes.values()].map((d) => d.marketId));
    const proposal = nth(
      [...p.proposals.values()].filter((each) => !disputed.has(each.marketId)),
      n,
    );
    return proposal
      ? {
          contract: "RESOLUTION",
          name: "DisputeOpened",
          args: {
            disputeId: String(p.disputes.size + 1),
            marketId: proposal.marketId,
            challenger: who(n),
            kind: "1",
            bond: "5",
            ground: "0",
            evidenceHash: hashOf(0x801),
            claim: digit(n, 2),
          },
        }
      : null;
  },
  VoteCommitted: (p, n) => {
    const dispute = nth(p.disputes.values(), n);
    return dispute && !p.votes.has(`${dispute.disputeId}:0:${who(n)}`)
      ? {
          contract: "RESOLUTION",
          name: "VoteCommitted",
          args: { disputeId: dispute.disputeId, round: "0", juror: who(n), weight: String(n + 1) },
        }
      : null;
  },
  MarketFinalized: (p, n) => {
    const market = nth(
      [...p.markets.values()].filter((m) => m.state === "OPEN"),
      n,
    );
    return market ? { name: "MarketFinalized", args: { marketId: market.marketId, outcome: digit(n, 3) } } : null;
  },
  FeesDistributed: (p, n) => {
    const market = nth(
      [...p.markets.values()].filter((m) => m.state === "FINAL" && !m.feesDistributed),
      n,
    );
    return market
      ? { name: "FeesDistributed", args: { marketId: market.marketId, amount: "0", keeper: who(n), keeperTip: "0" } }
      : null;
  },
  PositionRedeemed: (p, n) => {
    const held = nth(
      [...p.positions.values()].filter(
        (each) => p.markets.get(each.marketId)?.state === "FINAL" && each.yesShares + each.noShares !== "00",
      ),
      n,
    );
    if (!held) return null;
    const outcome = p.markets.get(held.marketId)!.finalOutcome;
    const payout =
      outcome === "INVALID" ? held.costMicros! : String(BigInt(outcome === "YES" ? held.yesShares : held.noShares) * 1_000_000n);
    return {
      name: "PositionRedeemed",
      args: { marketId: held.marketId, account: held.account, yes: held.yesShares, no: held.noShares, payout },
    };
  },
  MakerWithdrawn: (p, n) => {
    const free = BigInt(p.makers.get(who(n))?.freeMicros ?? "0");
    return free > 0n ? { name: "MakerWithdrawn", args: { maker: who(n), amount: String((BigInt(n) % free) + 1n) } } : null;
  },
  Registered: (p, n) =>
    p.accounts.get(who(n))?.registered
      ? null
      : { contract: "REGISTRY", name: "Registered", args: { account: who(n), feePaid: "1" } },
  RoleJoined: (_, n) => ({
    contract: "REGISTRY",
    name: "RoleJoined",
    args: { account: who(n), role: digit(n, 6), amount: String(n + 1) },
  }),
  CreditGained: (_, n) => ({
    contract: "REGISTRY",
    name: "CreditGained",
    args: { account: who(n), role: digit(n, 6), amount: "1", credit: String(n) },
  }),
  Staked: (_, n) => ({ contract: "JURORS", name: "Staked", args: { juror: who(n), amount: String(n + 1) } }),
  TemplateRegistered: (_, n) => ({
    name: "TemplateRegistered",
    args: { templateId: hashOf(0x500 + (n % 3)), cls: "0", parserHash: hashOf(0x510), uri: `ipfs://${n}` },
  }),
  Anchored: (_, n) => ({
    contract: "ANCHOR",
    name: "Anchored",
    args: { root: hashOf(0x600 + (n % 5)), by: who(n), at: String(1000 + n) },
  }),
  SuccessorAdopted: (_, n) => ({
    contract: "GOVERNOR",
    name: "SuccessorAdopted",
    args: { registry: who(n), effectiveAt: String(2000 + n) },
  }),
} satisfies Record<string, (p: ProtocolProjection, n: number) => NewEvent | null>;
type Name = keyof typeof happenings;
const names = Object.keys(happenings) as Name[];

// ---- the histories -----------------------------------------------------------------------------

type Blocks = [Name, number][][];
type ChainStep =
  | { do: "mine"; blocks: Blocks }
  | { do: "reorg"; depth: number; blocks: Blocks }
  | { do: "return"; to: number; blocks: Blocks }
  | { do: "finalize"; depth: number };
interface Sync {
  do: "sync";
  worker: number;
  /** Bit i: the provider answers call i from a node that has not seen the last step of the chain. */
  behind: number;
  /** The provider repeats every log, and those before the range. */
  repeats: boolean;
  /** The most logs the provider answers with. */
  limit: number | null;
  /** What happens while the provider is about to answer one of the calls. */
  during: { call: number; what: ChainStep | { do: "refuse" } | { do: "takeover"; after: ChainStep } } | null;
  /** The write, or the commit, that the database fails: before it is done or after, and whether the process ends with it. */
  database: { nth: number; commits: boolean; after: boolean; restart: boolean } | null;
}
type Step = ChainStep | Sync | { do: "restart"; worker: number } | { do: "wait" };

const upTo = (length: number) => ({ maxLength: length, size: "max" as const });
const anyBlocks: fc.Arbitrary<Blocks> = fc.array(fc.array(fc.tuple(fc.constantFrom(...names), fc.nat(9999)), upTo(4)), {
  minLength: 1,
  ...upTo(4),
});
/** A market from its creation to its payout: few random events get that far. */
const wholeLife: fc.Arbitrary<Blocks> = fc
  .tuple(
    fc.integer({ min: 1, max: 6 }),
    fc.tuple(...names.slice(0, names.indexOf("MakerWithdrawn")).map((name) => fc.tuple(fc.constant(name), fc.nat(9999)))),
  )
  .map(([size, life]) => Array.from({ length: Math.ceil(life.length / size) }, (_, i) => life.slice(i * size, (i + 1) * size)));
const blocks = fc.oneof({ weight: 3, arbitrary: anyBlocks }, { weight: 1, arbitrary: wholeLife });
const mines = fc.record({ do: fc.constant("mine" as const), blocks });
const reorgs = fc.record({ do: fc.constant("reorg" as const), depth: fc.integer({ min: 1, max: 8 }), blocks });
const returns = fc.record({ do: fc.constant("return" as const), to: fc.nat(7), blocks });
const finalizes = fc.record({ do: fc.constant("finalize" as const), depth: fc.nat(6) });
const chainStep: fc.Arbitrary<ChainStep> = fc.oneof(
  { weight: 3, arbitrary: mines },
  { weight: 3, arbitrary: reorgs },
  { weight: 1, arbitrary: returns },
  { weight: 2, arbitrary: finalizes },
);
const meanwhile = fc.oneof(
  { weight: 3, arbitrary: reorgs },
  { weight: 1, arbitrary: fc.oneof(mines, returns, finalizes) },
  { weight: 1, arbitrary: fc.constant({ do: "refuse" as const }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("takeover" as const), after: chainStep }) },
);
const ALWAYS = 2 ** 24 - 1;
const sync: fc.Arbitrary<Sync> = fc.record({
  do: fc.constant("sync" as const),
  worker: fc.nat(1),
  behind: fc.oneof(
    { weight: 3, arbitrary: fc.constant(0) },
    { weight: 3, arbitrary: fc.integer({ min: 1, max: ALWAYS }) },
    { weight: 1, arbitrary: fc.constant(ALWAYS) },
  ),
  repeats: fc.boolean(),
  limit: fc.option(fc.integer({ min: 1, max: 4 }), { freq: 4 }),
  during: fc.option(fc.record({ call: fc.integer({ min: 1, max: 10 }), what: meanwhile }), { freq: 2 }),
  database: fc.oneof(
    { weight: 5, arbitrary: fc.constant(null) },
    {
      weight: 1,
      arbitrary: fc.record({
        nth: fc.integer({ min: 1, max: 40 }),
        commits: fc.constant(false),
        after: fc.boolean(),
        restart: fc.boolean(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        nth: fc.integer({ min: 1, max: 2 }),
        commits: fc.constant(true),
        after: fc.boolean(),
        restart: fc.boolean(),
      }),
    },
  ),
});
const history = fc.array(
  fc.oneof<fc.WeightedArbitrary<Step>[]>(
    { weight: 5, arbitrary: chainStep },
    { weight: 7, arbitrary: sync },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("restart" as const), worker: fc.nat(1) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant("wait" as const) }) },
  ),
  { minLength: 1, maxLength: 30, size: "max" },
);

// ---- the world the indexer runs in -------------------------------------------------------------

/** The errors a sync may end with here. Any other, such as a broken constraint of the database, fails the test. */
const EXPECTED = new Set([
  "PROVIDER_REFUSED",
  "UNKNOWN_BLOCK",
  "query returned too many results",
  "DATABASE_FAILED",
  "CHAIN_LEASE_LOST",
  "CHAIN_VERSION_CONFLICT",
  "CHAIN_ANCESTOR_UNKNOWN",
]);

/** What the runs went through: when they no longer get to one of these, the test says less than its name. */
const reached = {
  rolledBack: 0,
  wentBack: 0,
  refused: 0,
  tooManyLogs: 0,
  failedBefore: 0,
  failedAfter: 0,
  restarted: 0,
  tookOver: 0,
  answeredBehind: 0,
  disturbed: 0,
};
const removed = new Set<string>();

/** Fails one write of the current sync. A process that ends with it loses its connection: the server rolls back. */
function connectionTo(pool: Pool) {
  let fault: Sync["database"] = null;
  let left = 0;
  let lost = false;
  const through = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    const word = sql.trimStart().split(/\s/, 1)[0]!.toUpperCase();
    if (word === "ROLLBACK") return run();
    if (lost) throw new Error("DATABASE_FAILED");
    if (!fault || word === "SELECT" || (fault.commits && word !== "COMMIT") || --left > 0) return run();
    const { after: done, restart } = fault;
    fault = null;
    lost = restart;
    if (done) await run();
    reached[done ? "failedAfter" : "failedBefore"]++;
    throw new Error("DATABASE_FAILED");
  };
  return {
    fail(next: Sync["database"]) {
      fault = next;
      left = next?.nth ?? 0;
    },
    isLost: () => lost,
    pool: {
      query: (sql: string, params?: unknown[]) => through(sql, () => pool.query(sql, params)),
      async connect() {
        const client = await pool.connect();
        return {
          query: (sql: string, params?: unknown[]) => through(sql, () => client.query(sql, params)),
          release: () => client.release(),
        };
      },
    } as unknown as Pool,
  };
}

/**
 * Contract reads as the production reader makes them (protocol-log-reader.ts): of the entries that the events name, and
 * of the number of markets when one was created. What else differs, it does not see.
 */
function contractsAgree(truth: ProtocolProjection, candidate: ProtocolProjection, events: readonly ProtocolEvent[]) {
  const named = (contract: string, name: string) =>
    events.filter((e) => e.contract === contract).map((e) => String(e.args[name]));
  const checked: Partial<Record<keyof ProtocolProjection, string[]>> = {
    markets: named("MARKETS", "marketId"),
    positions: events
      .filter((e) => e.contract === "MARKETS")
      .flatMap((e) => [e.args.account, e.args.maker, e.args.taker].map((account) => `${e.args.marketId}:${account}`)),
    makers: named("MARKETS", "maker"),
    digests: named("MARKETS", "digest"),
    accounts: named("REGISTRY", "account"),
    proposals: named("RESOLUTION", "id"),
    disputes: named("RESOLUTION", "disputeId"),
    jurors: named("JURORS", "juror"),
    anchors: named("ANCHOR", "root"),
  };
  const changes = projectionChanges(truth, candidate);
  return (
    Object.entries(checked).every(
      ([kind, keys]) => !keys.some((key) => changes[kind as keyof ProtocolProjection].includes(key)),
    ) &&
    (!events.some((e) => e.name === "MarketCreated") || truth.markets.size === candidate.markets.size)
  );
}

const TABLES: Record<keyof ProtocolProjection, string> = {
  accounts: "accounts",
  templates: "templates",
  markets: "markets",
  positions: "positions",
  makers: "makers",
  digests: "quote_digests",
  fills: "fills",
  anchors: "anchors",
  successors: "successors",
  proposals: "proposals",
  disputes: "disputes",
  rounds: "rounds",
  votes: "votes",
  jurors: "jurors",
  rewardPool: "reward_pool",
  fees: "fees",
};
/** Everything the indexer wrote for deployment $1 above block $2, in one row. */
const STORED = `SELECT json_build_object(
  'cursor', (SELECT json_build_object('number', block_number::text, 'hash', '0x'||encode(block_hash,'hex'), 'timestamp', block_timestamp::text, 'head', head_number::text, 'gate', gate_reason)
    FROM chain.cursors WHERE deployment_id=$1),
  'moved', (SELECT payload FROM operations.outbox WHERE event_type IN ('chain.synced','chain.reorged') AND aggregate_id=$1 ORDER BY event_version DESC LIMIT 1),
  'events', (SELECT json_agg(json_build_object('contract', contract, 'emitter', '0x'||encode(emitter,'hex'), 'name', name, 'args', args, 'blockNumber', block_number::text, 'blockHash', '0x'||encode(block_hash,'hex'),
    'txHash', '0x'||encode(tx_hash,'hex'), 'txIndex', tx_index, 'logIndex', log_index) ORDER BY block_number, log_index) FROM protocol.events WHERE deployment_id=$1 AND canonical),
  'blocks', (SELECT json_agg('0x'||encode(hash,'hex') ORDER BY number) FROM chain.blocks WHERE deployment_id=$1 AND canonical AND number>$2),
  'told', (SELECT json_object_agg(payload->>'marketId', payload) FROM (SELECT DISTINCT ON (aggregate_id) payload FROM operations.outbox
    WHERE event_type='market.indexed' AND payload->>'deploymentId'=$1 ORDER BY aggregate_id, event_version DESC) AS latest),
  ${["account_roles", "credit"].map((table) => `'${table === "credit" ? "credit" : "roles"}', (SELECT json_object_agg('0x'||encode(account,'hex')||':'||role, data) FROM protocol.${table} WHERE deployment_id=$1)`).join(",\n  ")},
  ${Object.entries(TABLES)
    .map(([kind, table]) => `'${kind}', (SELECT json_object_agg(key, data) FROM protocol.${table} WHERE deployment_id=$1)`)
    .join(",\n  ")}
) AS stored`;
type Stored = {
  cursor: { number: string; hash: string; timestamp: string; head: string; gate: string | null } | null;
  moved: Record<string, string> | null;
  events: object[] | null;
  blocks: string[] | null;
  told: Record<string, object> | null;
} & Record<"roles" | "credit", object | null> &
  Record<string, unknown>;

type Block = ReturnType<FakeChain["mine"]>;
type Rules = Awaited<ReturnType<ChainIndexStore["protocolRules"]>>;
const UNDISTURBED: Omit<Sync, "do" | "worker"> = { behind: 0, repeats: false, limit: null, during: null, database: null };

let t: TestDatabase;
let clock = 0;
let deployments = 0;
const pass = async (seconds: number) => void (await t.db.exec(`SET blink.test_clock_offset_seconds='${(clock += seconds)}'`));

async function world() {
  const deploymentId = `random-${++deployments}`;
  await t.setRole(null);
  await seedProtocolDeployment(t.pool, deploymentId);
  await t.setRole("blink_indexer");
  const store = postgresProtocolIndexStore(t.pool);
  const rules: Rules = await store.protocolRules(deploymentId);
  const fold = (events: readonly ProtocolEvent[]) => foldProtocolEvents(events, rules.params, rules.unit);

  const chain = new FakeChain(BASELINE);
  /** The chain as it was before its last step. */
  const older = new FakeChain(BASELINE);
  const mined = new Map<string, Block>();
  const dropped: ReturnType<FakeChain["snapshot"]>[] = [];
  let finalized: bigint | null = null;
  /** The canonical blocks in the database after the last step. */
  let kept: Block[] = [];
  /** After a rollback the gate is closed until the indexer is at the head. */
  let closed = false;
  const hashAt = (number: bigint) => chain.at(number)?.hash;
  const branchOf = (hash: string): Block[] => {
    const block = mined.get(hash);
    return block ? [...branchOf(block.parentHash), block] : [];
  };
  const mine = (all: Blocks) => {
    for (const picks of all) {
      let tip = fold(chain.allEvents());
      const events: NewEvent[] = [];
      for (const [name, n] of picks) {
        const event = happenings[name](tip, n);
        if (!event) continue;
        const number = chain.head + 1n;
        const placed = {
          contract: "MARKETS" as const,
          emitter: MARKET_ADDRESS,
          ...event,
          blockNumber: number,
          blockHash: hashOf(0),
          blockTimestamp: 1000n + number * 2n,
          txHash: hashOf(0),
          txIndex: events.length,
          logIndex: events.length,
        };
        tip = applyProtocolEvents(tip, [placed], rules.params, rules.unit);
        events.push(event);
      }
      const block = chain.mine(events);
      mined.set(block.hash, block);
    }
  };
  const move = (step: ChainStep) => {
    const was = chain.snapshot();
    const floor = finalized ?? BASELINE;
    if (step.do === "finalize") {
      // Final is what every node has: a node that is behind is on the same branch up to there.
      let number = chain.head - BigInt(step.depth);
      while (number > floor && older.at(number)?.hash !== hashAt(number)) number--;
      if (number > floor) finalized = number;
      return;
    }
    if (step.do === "reorg") {
      const to = chain.head - BigInt(step.depth);
      dropped.push(was);
      chain.rewind(to < floor ? floor : to);
    }
    if (step.do === "return") {
      const branch = nth(
        dropped.filter((each) => each.blocks.get(floor)?.hash === hashAt(floor)),
        step.to,
      );
      if (branch) {
        dropped.push(was);
        chain.restore(branch);
        reached.wentBack++;
        // Not always longer than the branch it replaces: the blocks of this step are left out for an even choice.
        if (step.to % 2 === 0) return older.restore(was);
      }
    }
    mine(step.blocks);
    older.restore(was);
  };

  const start = (id: string) => {
    const connection = connectionTo(t.pool);
    const worker = {
      id,
      connection,
      plan: UNDISTURBED,
      calls: 0,
      indexer: null as unknown as ReturnType<typeof createChainIndexer>,
    };
    // Three answers are left out, because the indexer cannot notice them. Its contract reads see only what the events name,
    // and it does not check that each block names the one before it.
    // 1. Nodes on different branches take turns from the logs of a range on: from there on, one of them answers.
    // 2. Too few logs, all of them of the branch that the end is on: the missing ones are added.
    // 3. A block is final for one node while another is still on a branch without it: `finalize` stops below that.
    let end: Awaited<ReturnType<ChainLogReader["block"]>> = null;
    let oneNode: "behind" | "ahead" | null = null;
    const apart = () => {
      const both = chain.head < older.head ? chain.head : older.head;
      return chain.at(both)?.hash !== older.at(both)?.hash;
    };
    const answer = async <T>(
      name: keyof ChainLogReader,
      from: (node: ChainLogReader, which: FakeChain) => Promise<T>,
    ): Promise<T> => {
      const { plan } = worker;
      const call = ++worker.calls;
      if (call === 1) oneNode = null;
      if (plan.during?.call === call) {
        const { what } = plan.during;
        reached.disturbed++;
        if (what.do === "refuse") {
          reached.refused++;
          throw new Error("PROVIDER_REFUSED");
        }
        if (what.do === "takeover") {
          move(what.after);
          await pass(LEASE_SECONDS + 1);
          const other = workers.find((each) => each.id !== id)!;
          await run(other, UNDISTURBED);
          reached.tookOver++;
        } else move(what);
      }
      const behind = oneNode ? oneNode === "behind" : Math.floor(plan.behind / 2 ** (call - 1)) % 2 === 1;
      if (name === "logs" && apart()) oneNode = behind ? "behind" : "ahead";
      if (behind) reached.answeredBehind++;
      const node = behind ? older : chain;
      return from(
        node.reader({ finalized, duplicateLogs: plan.repeats, overlappingLogs: plan.repeats, maxLogs: plan.limit ?? Infinity }),
        node,
      );
    };
    const reader: ChainLogReader = {
      chainId: () => answer("chainId", (node) => node.chainId()),
      head: () => answer("head", (node) => node.head()),
      finalized: () => answer("finalized", (node) => node.finalized()),
      block: async (number) => (end = await answer("block", (node) => node.block(number))),
      logs: async (address, from, to) => {
        const logs = await answer("logs", (node) => node.logs(address, from, to));
        const branch = branchOf(end!.hash);
        if (!logs.every((log) => branch.some((block) => block.hash === log.blockHash))) return logs;
        const answered = new Set(logs.map((log) => `${log.blockHash}:${log.logIndex}`));
        return [
          ...logs,
          ...branch
            .flatMap((block) => block.events)
            .filter((e) => e.blockNumber >= from && !answered.has(`${e.blockHash}:${e.logIndex}`)),
        ];
      },
      agrees: (hash, projection, events) =>
        answer("agrees", async (_, node) => {
          const block = [...node.snapshot().blocks.values()].find((each) => each.hash === hash);
          if (!block) throw new Error("UNKNOWN_BLOCK");
          return contractsAgree(fold(node.allEvents(block.number)), projection, events!);
        }),
    };
    worker.indexer = createChainIndexer({
      store: postgresProtocolIndexStore(connection.pool),
      reader,
      deploymentId,
      marketAddress: MARKET_ADDRESS,
      deploymentBlock: BASELINE + 1n,
      workerId: id,
      rangeSize: 6,
      leaseMs: LEASE_SECONDS * 1000,
    });
    return worker;
  };
  type Worker = ReturnType<typeof start>;
  const workers: Worker[] = [start("w0"), start("w1")];
  const restart = (worker: Worker) => {
    workers[workers.indexOf(worker)] = start(worker.id);
    reached.restarted++;
  };

  async function run(worker: Worker, plan: Omit<Sync, "do" | "worker">) {
    worker.plan = plan;
    worker.calls = 0;
    worker.connection.fail(plan.database);
    try {
      const before = await store.loadCursor(deploymentId);
      const result = await worker.indexer.syncOnce();
      if (result.reorgedTo !== null) {
        const branch = branchOf(before?.blockHash ?? "");
        const events = branch.flatMap((block) => block.events);
        if (!plan.during) {
          const replaced = [chain, older].some(
            (node) => ![undefined, before?.blockHash].includes(node.at(before!.blockNumber)?.hash),
          );
          assert.ok(replaced, "a rollback only when a node has another block at the cursor");
          const common = kept.filter((block) => hashAt(block.number) === block.hash).at(-1)?.number ?? BASELINE;
          if (!plan.behind) assert.equal(result.reorgedTo, common, "a rollback to the last block in common");
        }
        reached.rolledBack++;
        assert.equal((await store.loadCursor(deploymentId))?.gateReason, "REORG_IN_PROGRESS", "a rollback closes the gate");
        for (const key of projectionChanges(fold(events), fold(events.filter((e) => e.blockNumber <= result.reorgedTo!))).removed)
          removed.add(key.split(":")[0]!);
      }
      return result;
    } catch (error) {
      if (!(error instanceof Error) || !EXPECTED.has(error.message)) throw error;
      if (error.message === "query returned too many results") reached.tooManyLogs++;
      return null;
    } finally {
      worker.plan = UNDISTURBED;
      worker.connection.fail(null);
      if (worker.connection.isLost()) restart(worker);
    }
  }

  /** The database holds the state at the block that the cursor names, whether or not that block is still on the chain. */
  async function check() {
    const { rows } = await t.pool.query(STORED, [deploymentId, BASELINE.toString()]);
    const { cursor, moved, events, blocks: headers, told, roles, credit, ...projection } = (rows[0] as { stored: Stored }).stored;
    const branch = cursor ? branchOf(cursor.hash) : [];
    const emitted = branch.flatMap((block) => block.events);
    const expected = fold(emitted);
    assert.equal(
      cursor?.number ?? BASELINE.toString(),
      (branch.at(-1)?.number ?? BASELINE).toString(),
      "the cursor names a block that was mined",
    );
    const tip = branch.at(-1);
    if (tip) {
      assert.equal(cursor?.timestamp, tip.timestamp.toString(), "with the time of that block");
      const { blockNumber = moved?.ancestorNumber, blockHash = moved?.ancestorHash } = moved ?? {};
      assert.deepEqual([blockNumber, blockHash], [cursor?.number, cursor?.hash], "the last message names the cursor");
    }
    assert.deepEqual(
      events ?? [],
      emitted.map(({ blockNumber, blockTimestamp: _, ...rest }) => ({ ...rest, blockNumber: blockNumber.toString() })),
      "the events of that branch, in order",
    );
    for (const [kind, entries] of Object.entries(expected))
      assert.deepEqual(projection[kind] ?? {}, Object.fromEntries(entries), `the ${kind} after those events`);
    const perRole = (part: "roles" | "credit") =>
      Object.fromEntries(
        [...expected.accounts.values()].flatMap((a) =>
          Object.entries(a[part]).map(([role, data]) => [`${a.address}:${role}`, data]),
        ),
      );
    assert.deepEqual(roles ?? {}, perRole("roles"), "the roles of the accounts");
    assert.deepEqual(credit ?? {}, perRole("credit"), "the credit of the accounts");
    const inBranch = new Set(branch.map((block) => block.hash));
    kept = (headers ?? []).flatMap((hash) => mined.get(hash) ?? []);
    assert.deepEqual(
      (headers ?? []).filter((hash) => !inBranch.has(hash)),
      [],
      "no canonical block of another branch",
    );
    for (const block of branch)
      if (block.events.length || block === branch.at(-1))
        assert.ok(headers?.includes(block.hash), `the header of block ${block.number}`);
    for (const { name, args, blockNumber, txHash } of emitted)
      if (name === "MarketCreated")
        assert.deepEqual(
          told?.[args.marketId as string],
          { deploymentId, marketId: args.marketId, specHash: args.specHash, blockNumber: blockNumber.toString(), txHash },
          `the worker knows market ${args.marketId} as it is now`,
        );
    // No final block changes here, and the contracts always agree with the events of a branch: both gates would be false alarms.
    assert.ok(!cursor?.gate || cursor.gate === "REORG_IN_PROGRESS", `a false alarm: ${cursor?.gate}`);
    if (closed && !cursor?.gate) assert.equal(cursor?.number, cursor?.head, "the gate opens at the head, not before");
    closed = cursor?.gate === "REORG_IN_PROGRESS";
    return cursor;
  }

  return {
    async take(step: Step) {
      if (step.do === "wait") await pass(LEASE_SECONDS + 1);
      else if (step.do === "restart") restart(workers[step.worker]!);
      else if (step.do === "sync") await run(workers[step.worker]!, step);
      else return move(step);
      await check();
    },
    /** The chain goes on and nothing disturbs the indexer any more. */
    async settle() {
      await pass(LEASE_SECONDS + 1);
      const at = BigInt((await check())?.number ?? BASELINE);
      do mine([[]]);
      while (chain.head <= at);
      const syncs = [];
      // A sync that changes nothing is not expected here: each gets at least one block further, or rolls back.
      const enough = Number(chain.head - BASELINE) + 2;
      while (syncs.at(-1)?.advancedTo !== chain.head && syncs.length < enough)
        syncs.push(await run(workers[0]!, { ...UNDISTURBED, repeats: true }));
      const cursor = await check();
      assert.deepEqual(
        [cursor?.number, cursor?.hash, cursor?.gate],
        [chain.head.toString(), hashAt(chain.head), null],
        "the indexer is at the head",
      );
      assert.equal((await workers[0]!.indexer.health()).ready, true);
    },
  };
}

before(async () => {
  t = await createTestDatabase();
  // Time passes only when a history says so.
  await t.db.exec(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
    SELECT to_timestamp(1800000000) + make_interval(secs => COALESCE(NULLIF(current_setting('blink.test_clock_offset_seconds',true),''),'0')::double precision)
  $$`);
});
after(() => t.close());

test("whatever happens to the chain, the provider, the database and the process, the index is the chain", async () => {
  await fc.assert(
    fc.asyncProperty(history, async (steps) => {
      const w = await world();
      for (const step of steps) await w.take(step);
      await w.settle();
    }),
    { seed: SEED, numRuns: RUNS, noDefaultPlugins: true, plugins: [fc.defaultReporter({ includeErrorInReport: true })] },
  );
  for (const [what, times] of Object.entries(reached)) assert.ok(times > 0, `no history got to: ${what}`);
  assert.deepEqual([...removed].sort(), Object.keys(TABLES).sort(), "a reorg took back entries of every kind");
});
