import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ContractFunctionRevertedError, encodeErrorResult, keccak256, type Hex } from "viem";
import { MARKET_SPEC_MAX_BYTES, QUESTION_CLASS, agentAbi, templateIdFor } from "../packages/client/src/index.ts";
import { GENERIC_TEMPLATE_URI, creator } from "../examples/agents/src/roles/creator.ts";
import { juror } from "../examples/agents/src/roles/juror.ts";
import { maker } from "../examples/agents/src/roles/maker.ts";
import { proposer } from "../examples/agents/src/roles/proposer.ts";
import { loadState, saveState } from "../examples/agents/src/lib/state.ts";
import {
  FakeLogChain,
  LONG_HEAD,
  MARKETS,
  ME,
  OTHER,
  RESOLUTION,
  START_BLOCK,
  THIRD,
  cleanFakeDirs,
  fakeAgent,
  timestampOf,
  type FakeAgent,
} from "./helpers/fake-log-chain.ts";

// The reference roles are driven in process against a node that, like the public Base Sepolia
// endpoint, refuses an `eth_getLogs` over 200 blocks, on a chain that is 3.2 million blocks past
// the deployment's start. Nothing here opens a socket.

after(cleanFakeDirs);

const RANGE = 200;
const CHUNKS = 3;
/** One tick reads at most this many blocks of one scan. */
const PER_TICK = RANGE * CHUNKS;

const events = (agent: FakeAgent, name: string) => agent.lines.filter((l) => l.event === name);
const wrote = (chain: FakeLogChain) => chain.calls.filter((c) => c.startsWith("writeContract:") || c.startsWith("estimateContractGas:"));
const withClient = (agent: FakeAgent, client: Record<string, unknown>) => Object.assign(agent.ctx as object, { client });

// ---- creator ----

const SUGGESTION = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
/** What every readable spec has. */
const BASE = { schema: "blink.market-spec/0.2", sources: [] };
const RULES = { ...BASE, question: "Will it rain?", resolution: { yes: "It rains.", no: "It does not rain." } };
const DRAFT = { key: "q1", spec: { class: "B", title: "Will it rain?", ...RULES }, closeInSeconds: 60, maxPairs: 2 };
const SPEC_HASH = keccak256(new TextEncoder().encode(JSON.stringify(DRAFT.spec)));
const armCreator = (agent: FakeAgent) => {
  Object.assign(agent.ctx as object, { model: { questions: async () => [DRAFT] } });
  withClient(agent, { listSuggestions: async () => ({ items: [] }) });
  return agent;
};
const creatorOptions = (origin: number) => ({
  range: RANGE,
  chunks: CHUNKS,
  origin,
  readContract: ({ functionName }: { functionName: string }): never => {
    throw new Error("REACHED_READ:" + functionName);
  },
});
const creatorAgent = async (chain: FakeLogChain, origin: number) => armCreator(await fakeAgent(chain, creatorOptions(origin)));

test("a first creator run reads only blocks from its state's creation on, and goes on to create once nothing of its own is there", async () => {
  const chain = new FakeLogChain();
  const agent = await creatorAgent(chain, LONG_HEAD - 150);
  // Nothing of this creator is on the chain: the check is complete and the creation goes on to the chain's room.
  await assert.rejects(() => creator(agent.ctx), /REACHED_READ:/);
  assert.ok(chain.reads.length >= 1);
  assert.ok(chain.lowest() >= LONG_HEAD - 150, "nothing below the creation block is read");
  assert.ok(chain.widest() <= RANGE, "no read is wider than the range");
});

test("a creator whose scan lags the head does not create, and reads at most the per-tick bound", async () => {
  const chain = new FakeLogChain();
  // The state is old: a long downtime left the scan 3 million blocks behind.
  const agent = await creatorAgent(chain, START_BLOCK);
  await creator(agent.ctx);
  assert.deepEqual(wrote(chain), []);
  assert.ok(!chain.calls.some((c) => c.startsWith("readContract:")), "the room is not even read while the answer is unknown");
  assert.equal(chain.reads.length, CHUNKS, "one tick reads at most the configured number of chunks");
  assert.ok(chain.widest() <= RANGE);
  assert.equal(chain.lowest(), START_BLOCK);
  // The next tick goes on from there.
  await creator(agent.ctx);
  assert.equal(chain.reads.length, 2 * CHUNKS);
  assert.equal(chain.reads[CHUNKS]!.fromBlock, START_BLOCK + PER_TICK);
  assert.deepEqual(wrote(chain), []);
});

test("a creation found in a late chunk is found after several ticks, and the item is then done without a second creation", async () => {
  const chain = new FakeLogChain();
  // The market landed in the 8th chunk of the lagging scan.
  const origin = LONG_HEAD - 12 * RANGE;
  chain.add(origin + 7 * RANGE + 5, MARKETS, "MarketCreated", { marketId: 3n, creator: ME, specHash: SPEC_HASH });
  // A market of another creator with the same hash does not count, nor does another hash of this one.
  chain.add(origin + 100, MARKETS, "MarketCreated", { marketId: 4n, creator: OTHER, specHash: SPEC_HASH });
  chain.add(origin + 120, MARKETS, "MarketCreated", { marketId: 5n, creator: ME, specHash: ("0x" + "99".repeat(32)) as Hex });
  const agent = await creatorAgent(chain, origin);
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.equal(events(agent, "market_exists").length, 0);
  assert.deepEqual(wrote(chain), []);
  await creator(agent.ctx);
  assert.deepEqual(events(agent, "market_exists").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(wrote(chain), []);
  assert.ok(!chain.calls.some((c) => c.startsWith("readContract:")));
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
});

test("a creator that restarts continues from its saved cursor, and what it found before the restart is not lost", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 8 * RANGE;
  const otherHash = ("0x" + "99".repeat(32)) as Hex;
  chain.add(origin + 10, MARKETS, "MarketCreated", { marketId: 3n, creator: ME, specHash: otherHash });
  chain.add(origin + 5 * RANGE + 1, MARKETS, "MarketCreated", { marketId: 4n, creator: ME, specHash: SPEC_HASH });
  const first = await creatorAgent(chain, origin);
  await creator(first.ctx);
  assert.equal(events(first, "market_exists").length, 0);
  const cursor = (await loadState(first.dir)).chain!.scans["creator.created"]!;
  assert.equal(cursor.next, origin + PER_TICK);
  assert.deepEqual(cursor.found, [otherHash]);
  // The process restarts: the intent and the cursor come back from the directory.
  const reads = chain.reads.length;
  const second = armCreator(await first.restart());
  await creator(second.ctx);
  assert.equal(chain.reads[reads]!.fromBlock, origin + PER_TICK, "the new process does not read what the old one had read");
  assert.deepEqual(events(second, "market_exists").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(wrote(chain), []);
  assert.deepEqual((await loadState(first.dir)).chain!.scans["creator.created"]!.found.sort(), [otherHash, SPEC_HASH].sort());
});

// ---- maker ----

const DEPOSIT = 100_000_000n;
function makerAgent(chain: FakeLogChain, origin: number, extra: { confirmations?: number } = {}) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin,
    ...extra,
    readContract: ({ functionName }) => {
      throw new Error("REACHED_READ:" + functionName);
    },
  }).then((agent) => {
    withClient(agent, {
      listRfqs: async () => {
        throw new Error("REACHED_RFQS");
      },
    });
    return agent;
  });
}

test("a maker whose deposit scan lags the head neither deposits nor quotes", async () => {
  const chain = new FakeLogChain();
  const agent = await makerAgent(chain, START_BLOCK);
  await maker(agent.ctx);
  assert.deepEqual(wrote(chain), []);
  assert.deepEqual(agent.ctx.state.data.acted["maker.deposited"] ?? [], []);
  assert.ok(chain.widest() <= RANGE);
  assert.ok(chain.reads.length <= CHUNKS, "one tick reads at most the configured number of chunks, over all of its scans");
  await maker(agent.ctx);
  assert.deepEqual(wrote(chain), []);
});

test("a maker finds its earlier deposit in a late chunk and then deposits nothing", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 8 * RANGE;
  chain.add(origin + 6 * RANGE + 1, MARKETS, "MakerDeposited", { maker: ME, amount: DEPOSIT });
  chain.add(origin + 40, MARKETS, "MakerDeposited", { maker: OTHER, amount: DEPOSIT });
  const agent = await makerAgent(chain, origin);
  await maker(agent.ctx);
  await maker(agent.ctx);
  assert.equal(events(agent, "deposit_reconciled").length, 0);
  assert.deepEqual(wrote(chain), []);
  // The third tick reads the chunk with the deposit, then goes on to look for RFQs.
  await assert.rejects(() => maker(agent.ctx), /REACHED_RFQS/);
  assert.equal(events(agent, "deposit_reconciled").length, 1);
  assert.deepEqual(agent.ctx.state.data.acted["maker.deposited"], [DEPOSIT.toString()]);
  assert.deepEqual(wrote(chain), []);
});

test("a maker deposits exactly once when the scan is complete and the chain holds none", async () => {
  const chain = new FakeLogChain();
  const agent = await makerAgent(chain, LONG_HEAD - 100);
  const originalWrite = agent.ctx.walletClient.writeContract as unknown as (r: { functionName: string }) => Promise<Hex>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string }) => {
      const hash = await originalWrite(request);
      chain.nonce++;
      if (request.functionName === "depositMaker") {
        chain.head++;
        chain.add(chain.head, MARKETS, "MakerDeposited", { maker: ME, amount: DEPOSIT });
      }
      return hash;
    },
  });
  await assert.rejects(() => maker(agent.ctx), /REACHED_RFQS/);
  assert.equal(chain.callsOf("writeContract:depositMaker"), 1);
  assert.deepEqual(agent.ctx.state.data.acted["maker.deposited"], [DEPOSIT.toString()]);
  await assert.rejects(() => maker(agent.ctx), /REACHED_RFQS/);
  assert.equal(chain.callsOf("writeContract:depositMaker"), 1, "no second deposit");
});

test("a maker finds the markets of its fills over several chunks and keeps only its own, a few ticks after a restart too", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 9 * RANGE;
  // Deposited already; three fills of the maker among fills of others, in different chunks.
  const first = await makerAgent(chain, origin);
  first.ctx.state.data.acted["maker.deposited"] = [DEPOSIT.toString()];
  await first.ctx.state.save();
  const fill = (block: number, marketId: bigint, maker: Hex) =>
    chain.add(block, MARKETS, "QuoteFilled", { marketId, digest: "0x" + "01".repeat(32), maker, taker: THIRD, side: 0, quantity: 1n });
  fill(origin + 5, 11n, ME);
  fill(origin + 6, 12n, OTHER);
  fill(origin + 3 * RANGE, 13n, ME);
  fill(origin + 8 * RANGE + 50, 14n, ME);
  fill(origin + 8 * RANGE + 51, 14n, ME);
  const lookedAt: string[] = [];
  withClient(first, {
    listRfqs: async () => ({ items: [] }),
    getMarket: async ({ marketId }: { marketId: string }) => {
      lookedAt.push(marketId);
      return { market: { marketId, state: "OPEN" } };
    },
  });
  await maker(first.ctx);
  const midway = await loadState(first.dir);
  assert.ok(chain.reads.length <= CHUNKS);
  // Restart: the cursor and the markets found so far are on disk.
  const second = await first.restart();
  withClient(second, {
    listRfqs: async () => ({ items: [] }),
    getMarket: async ({ marketId }: { marketId: string }) => {
      lookedAt.push(marketId);
      return { market: { marketId, state: "OPEN" } };
    },
  });
  const before = chain.reads.length;
  assert.ok(midway.chain!.scans["maker.fills"]!.next > origin);
  for (let i = 0; i < 4; i++) await maker(second.ctx);
  // The second process never read the blocks the first had scanned.
  assert.ok(chain.reads.slice(before).every((r) => r.fromBlock >= midway.chain!.scans["maker.fills"]!.next));
  assert.ok(chain.reads.every((r) => r.toBlock - r.fromBlock + 1 <= RANGE));
  assert.deepEqual([...new Set(lookedAt)].sort(), ["11", "13", "14"], "only the maker's own fills lead to a redemption check");
});

// ---- proposer ----

const DISPUTE_ID = 9n;
function proposerAgent(chain: FakeLogChain, origin: number, extra: { confirmations?: number } = {}) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin,
    ...extra,
    readContract: ({ functionName }) => {
      throw new Error("REACHED_READ:" + functionName);
    },
  }).then((agent) => {
    withClient(agent, {
      listMarkets: async ({ state }: { state: string }) => ({
        items: state === "DISPUTED" ? [{ market: { marketId: "5", hardDeadline: 9_999_999_999, maxPairs: "2" }, spec: { ok: false } }] : [],
        next: null,
      }),
      getMarket: async () => ({ proposal: { proposer: ME, outcome: "YES" } }),
      listDisputes: async () => ({ items: [{ disputeId: DISPUTE_ID.toString(), kind: "RESULT", settled: false }] }),
    });
    return agent;
  });
}

test("a proposer whose appeal scan lags the head does not appeal and does not even read the dispute", async () => {
  const chain = new FakeLogChain();
  const agent = await proposerAgent(chain, START_BLOCK);
  await proposer(agent.ctx);
  assert.deepEqual(wrote(chain), []);
  assert.ok(!chain.calls.some((c) => c.startsWith("readContract:")));
  assert.equal(chain.reads.length, CHUNKS);
  assert.ok(chain.widest() <= RANGE);
});

test("a proposer that finds its earlier appeal records it and never appeals again", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 4 * RANGE;
  chain.add(origin + 3 * RANGE + 1, RESOLUTION, "Appealed", { disputeId: DISPUTE_ID, round: 1n, appealRound: 1, appellant: ME, bond: 5n });
  chain.add(origin + 10, RESOLUTION, "Appealed", { disputeId: 10n, round: 1n, appealRound: 1, appellant: OTHER, bond: 5n });
  const agent = await proposerAgent(chain, origin);
  await proposer(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["proposer.appealed"] ?? [], [], "the appeal is in the 4th chunk");
  await proposer(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["proposer.appealed"], [DISPUTE_ID.toString()]);
  assert.ok(!chain.calls.some((c) => c.startsWith("readContract:")));
  assert.deepEqual(wrote(chain), []);
  await proposer(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["proposer.appealed"], [DISPUTE_ID.toString()]);
});

test("a proposer with a complete scan and no appeal of its own goes on to the dispute", async () => {
  const chain = new FakeLogChain();
  const agent = await proposerAgent(chain, LONG_HEAD - 100);
  await assert.rejects(() => proposer(agent.ctx), /REACHED_READ:getDispute/);
  assert.ok(chain.lowest() >= LONG_HEAD - 100);
});

// ---- juror ----

const ROUND_START = "juror.round-start";
type DisputeView = { settled: boolean; currentRound: bigint };
type ApiRound = { round: number; level: number; snapshotAt: number };
function jurorAgent(chain: FakeLogChain, origin: number, dispute: DisputeView, rounds: ApiRound[] = []) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin,
    readContract: ({ functionName }) => {
      if (functionName === "getDispute")
        return [
          { marketId: 5n, challenger: OTHER, bond: 1n, kind: 1, ground: 0, evidenceHash: "0x00", settled: dispute.settled, timedOut: false, currentRound: dispute.currentRound, appealRound: 0, lastBond: 1n },
          { snapshotAt: 0n, commitEnd: 1n, revealEnd: 2n, appealEnd: 3n, committers: 3n, settled: true, restarted: false, leadingChoice: 0 },
        ];
      // The reward stream views: nothing accrued, so no claim is made.
      return 0n;
    },
  }).then((agent) => {
    withClient(agent, { listMarkets: async () => ({ items: [], next: null }), getDispute: async () => ({ rounds }) });
    return agent;
  });
}

test("a juror reads the votes of a finished dispute only from the round's start block, and settles nothing until it has all of them", async () => {
  const chain = new FakeLogChain();
  const startBlock = LONG_HEAD - 9 * RANGE;
  const votes = [
    { block: startBlock + 20, juror: OTHER },
    { block: startBlock + 5 * RANGE, juror: ME },
    { block: startBlock + 8 * RANGE + 3, juror: THIRD },
  ];
  for (const v of votes) chain.add(v.block, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 1n, juror: v.juror, weight: 1n });
  // A vote of an older dispute, long before the round started, is never asked for.
  chain.add(startBlock - 5 * RANGE, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 1n, juror: ("0x" + "dd".repeat(20)) as Hex, weight: 1n });
  const agent = await jurorAgent(chain, LONG_HEAD - 50, { settled: true, currentRound: 1n }, [{ round: 1, level: 0, snapshotAt: timestampOf(startBlock) }]);
  // The vote was committed in a round that began at `startBlock`.
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.acted[ROUND_START] = [`7:${timestampOf(startBlock)}`];
  await juror(agent.ctx);
  // Votes are still being read: nothing is settled yet.
  assert.deepEqual(chain.calls.filter((c) => c === "writeContract:settleVote"), []);
  assert.ok(chain.reads.filter((r) => r.eventName === "VoteCommitted" && r.args?.disputeId === 7n).every((r) => r.fromBlock >= startBlock));
  for (let i = 0; i < 6; i++) await juror(agent.ctx);
  const settled = chain.calls.filter((c) => c === "writeContract:settleVote");
  assert.equal(settled.length, 3, "each of the three votes of the round is settled once");
  assert.ok(chain.widest() <= RANGE);
  const voteReads = chain.reads.filter((r) => r.eventName === "VoteCommitted" && r.args?.disputeId === 7n);
  assert.equal(Math.min(...voteReads.map((r) => r.fromBlock)), startBlock, "the first block read is the round's start");
});

test("a juror recovers a commit that landed unacknowledged from the scan of its own votes", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 6 * RANGE;
  chain.add(origin + 4 * RANGE + 7, RESOLUTION, "VoteCommitted", { disputeId: 8n, round: 2n, juror: ME, weight: 1n });
  chain.add(origin + 9, RESOLUTION, "VoteCommitted", { disputeId: 8n, round: 2n, juror: OTHER, weight: 1n });
  const agent = await jurorAgent(chain, origin, { settled: false, currentRound: 2n });
  // A salt is saved, the commit's answer was lost.
  agent.ctx.state.data.salts["juror:8:2"] = "1:0x" + "ab".repeat(32);
  await juror(agent.ctx);
  assert.equal(events(agent, "commit_recovered").length, 0);
  await juror(agent.ctx);
  assert.deepEqual(events(agent, "commit_recovered").map((l) => l.vote), ["8:2"]);
  assert.deepEqual(chain.calls.filter((c) => c.startsWith("writeContract:")), []);
  assert.deepEqual(agent.ctx.state.data.acted["juror.committed"], ["8:2"]);
});

// ---- the catch-up scans at the top of a tick are best effort ----

/** A node that answers every other call and refuses the reads of one event, as a rate limit or a dropped connection would. */
const failReadsOf = (agent: FakeAgent, eventName: string, error: Error) => {
  const answer = agent.ctx.publicClient.getContractEvents.bind(agent.ctx.publicClient);
  Object.assign(agent.ctx.publicClient as object, {
    getContractEvents: (query: { eventName: string }) => (query.eventName === eventName ? Promise.reject(error) : answer(query as never)),
  });
};

test("a juror whose scan of its own commits fails still reveals a vote it knows is committed, and recovers nothing from the failed scan", async () => {
  const chain = new FakeLogChain();
  const now = timestampOf(LONG_HEAD);
  const agent = await fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin: LONG_HEAD - 50,
    readContract: ({ functionName }) => {
      if (functionName === "getDispute")
        return [
          { marketId: 5n, challenger: OTHER, bond: 1n, kind: 1, ground: 0, evidenceHash: "0x00", settled: false, timedOut: false, currentRound: 1n, appealRound: 0, lastBond: 1n },
          { snapshotAt: 0n, commitEnd: BigInt(now - 10), revealEnd: BigInt(now + 100), appealEnd: BigInt(now + 200), committers: 3n, settled: false, restarted: false, leadingChoice: 0 },
        ];
      return 0n;
    },
  });
  withClient(agent, { listMarkets: async () => ({ items: [], next: null }) });
  // Vote 7:1 is known to be committed; a salt of 8:2 has no landing recorded.
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = "1:0x" + "ab".repeat(32);
  agent.ctx.state.data.salts["juror:8:2"] = "0:0x" + "cd".repeat(32);
  failReadsOf(agent, "VoteCommitted", new Error("HTTP request failed.\n\nURL: https://rpc.example/v2/SECRETKEY\nStatus: 429"));
  await juror(agent.ctx);
  assert.deepEqual(chain.calls.filter((c) => c === "writeContract:revealVote"), ["writeContract:revealVote"], "the reveal goes out");
  assert.deepEqual(agent.ctx.state.data.acted["juror.revealed"], ["7:1"]);
  assert.deepEqual(agent.ctx.state.data.acted["juror.committed"], ["7:1"], "a scan that failed recovers nothing");
  const failed = events(agent, "scan_failed");
  assert.ok(failed.length >= 1);
  assert.equal(failed[0]!.scan, "juror.commits");
  assert.ok(typeof failed[0]!.code === "string" && failed[0]!.code !== "");
  assert.ok(!JSON.stringify(agent.lines).includes("SECRETKEY"), "the log names no URL or secret");
});

test("a juror whose next read of the chain fails at the top of a tick still reveals", async () => {
  const chain = new FakeLogChain();
  const now = timestampOf(LONG_HEAD);
  const agent = await fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin: LONG_HEAD - 50,
    readContract: ({ functionName }) => {
      if (functionName === "getDispute")
        return [
          { marketId: 5n, challenger: OTHER, bond: 1n, kind: 1, ground: 0, evidenceHash: "0x00", settled: false, timedOut: false, currentRound: 1n, appealRound: 0, lastBond: 1n },
          { snapshotAt: 0n, commitEnd: BigInt(now - 10), revealEnd: BigInt(now + 100), appealEnd: BigInt(now + 200), committers: 3n, settled: false, restarted: false, leadingChoice: 0 },
        ];
      return 0n;
    },
  });
  withClient(agent, { listMarkets: async () => ({ items: [], next: null }) });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = "1:0x" + "ab".repeat(32);
  chain.failNext = new Error("socket hang up");
  await juror(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["juror.revealed"], ["7:1"]);
  assert.equal(events(agent, "scan_failed").length, 1);
});

test("a proposer whose appeal scan fails still proposes on a due market, and does not appeal on what the failed scan did not show", async () => {
  const chain = new FakeLogChain();
  const now = timestampOf(LONG_HEAD);
  const agent = await fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin: LONG_HEAD - 50,
    readContract: ({ functionName }) => {
      if (functionName === "bondFor") return 1_000_000n;
      throw new Error("UNEXPECTED_READ:" + functionName);
    },
  });
  Object.assign(agent.ctx.deployment.params as object, { proposerBondBps: 500 });
  Object.assign(agent.ctx as object, { model: { outcome: async () => ({ outcome: "YES", evidence: new Uint8Array([1, 2, 3]) }) } });
  withClient(agent, {
    listMarkets: async ({ state }: { state: string }) => ({
      items:
        state === "OPEN"
          ? [{ market: { marketId: "5", specHash: "0x" + "00".repeat(32), closeAt: now - 100, proposalDeadline: now + 1_000, hardDeadline: now + 9_999, maxPairs: "2" }, spec: { ok: true, spec: { class: "B" } } }]
          : [],
      next: null,
    }),
    uploadContent: async () => ({ hash: "0x" + "ee".repeat(32) }),
  });
  chain.failNext = new Error("socket hang up");
  await proposer(agent.ctx);
  assert.ok(wrote(chain).includes("writeContract:propose"), "the due proposal is sent");
  assert.deepEqual(agent.ctx.state.data.acted["proposer.proposed"], ["5"]);
  const failed = events(agent, "scan_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.scan, "proposer.appeals");
});

// ---- an action whose own transaction may be in the unconfirmed tail waits instead of repeating ----

const actedList = (agent: FakeAgent, name: string) => agent.ctx.state.data.acted[name] ?? [];
const setNonceHistory = (chain: FakeLogChain, ...history: [number, number][]) => {
  chain.nonceHistory = history;
  chain.nonce = history.at(-1)![1];
};
/** Records every transaction a wallet sends as "<function>:<nonce>". */
const recordWrites = (agent: FakeAgent, onWrite: (request: { functionName: string; nonce?: number }) => void = () => undefined) => {
  const writes: string[] = [];
  const write = agent.ctx.walletClient.writeContract as unknown as (r: { functionName: string }) => Promise<Hex>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string; nonce?: number }) => {
      writes.push(`${request.functionName}:${request.nonce}`);
      onWrite(request);
      return write(request);
    },
  });
  return writes;
};

test("a maker whose saved deposit was mined in a block that is not confirmed yet neither drops the attempt nor deposits again", async () => {
  const chain = new FakeLogChain();
  // The node that serves the logs has not seen the newest two blocks, and the deposit is in the one before the head.
  chain.lag = 2;
  const agent = await makerAgent(chain, LONG_HEAD - 20, { confirmations: 3 });
  // Any transaction but the saved one is mined at once, so that a second deposit shows as a write and not as a wait.
  const writes = recordWrites(agent, (request) => {
    if (request.nonce !== 5) chain.nonce++;
  });
  agent.ctx.state.data.acted["maker.deposit-attempt"] = [JSON.stringify({ nonce: 5 })];
  setNonceHistory(chain, [0, 5], [LONG_HEAD - 1, 6]);
  chain.add(LONG_HEAD - 1, MARKETS, "MakerDeposited", { maker: ME, amount: DEPOSIT });
  await maker(agent.ctx);
  assert.equal(events(agent, "deposit_attempt_dropped").length, 0);
  assert.equal(chain.callsOf("estimateContractGas:approve"), 0, "no new approval, so no new deposit is on its way");
  assert.deepEqual(writes.filter((w) => w.startsWith("depositMaker") && w !== "depositMaker:5"), [], "a deposit, if any, repeats the saved nonce");
  assert.deepEqual(actedList(agent, "maker.deposited"), []);
  // Three blocks later the block of the deposit is confirmed, and it is found.
  chain.head += 3;
  await assert.rejects(() => maker(agent.ctx), /REACHED_RFQS/);
  assert.equal(events(agent, "deposit_reconciled").length, 1);
  assert.equal(chain.callsOf("estimateContractGas:approve"), 0);
  assert.deepEqual(agent.ctx.state.data.acted["maker.deposited"], [DEPOSIT.toString()]);
});

test("a proposer whose saved appeal was mined in a block that is not confirmed yet does not appeal again", async () => {
  const chain = new FakeLogChain();
  chain.lag = 2;
  const agent = await proposerAgent(chain, LONG_HEAD - 20, { confirmations: 3 });
  const writes = recordWrites(agent);
  agent.ctx.state.data.acted["proposer.appeal-intent"] = [JSON.stringify({ disputeId: DISPUTE_ID.toString(), nonce: 7 })];
  setNonceHistory(chain, [0, 7], [LONG_HEAD - 1, 8]);
  chain.add(LONG_HEAD - 1, RESOLUTION, "Appealed", { disputeId: DISPUTE_ID, round: 1n, appealRound: 1, appellant: ME, bond: 5n });
  // What the chain answers once the appeal has landed: a new round, which is not settled.
  Object.assign(agent.ctx.publicClient as object, {
    readContract: async () => [
      { appealRound: 1, lastBond: 5n },
      { settled: false, restarted: false, leadingChoice: 0, appealEnd: 0n },
    ],
  });
  await proposer(agent.ctx);
  assert.deepEqual(writes, [], "the saved appeal may have landed: nothing is sent");
  assert.equal(actedList(agent, "proposer.appeal-intent").length, 1, "the intent stays");
  chain.head += 3;
  await proposer(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["proposer.appealed"], [DISPUTE_ID.toString()]);
  assert.deepEqual(actedList(agent, "proposer.appeal-intent"), []);
  assert.deepEqual(writes, []);
});

// A creator with room for the draft, whose wallet is a small model of a node: a transaction that is
// sent at a nonce that is used already is refused as "nonce too low", one that is in the pool as
// "already known", and `control.create` decides what a createMarket does (stay in the pool, land, revert).
type CreatorControl = {
  /** Called for a createMarket that the node accepts into its pool at `nonce`. */
  create: (nonce: number) => void;
  /** What the wait for the receipt of a createMarket gives. */
  receipt: () => unknown;
  /** The nonce of the createMarket that is in the pool, until it lands. */
  pool?: number | undefined;
};
const CREATE_NONCE = 6;
async function creatorWithRoom(chain: FakeLogChain, control: CreatorControl, dir?: string, room = 10n ** 12n) {
  const cls = QUESTION_CLASS.B_VERIFIABLE;
  const agent = await fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    confirmations: 3,
    origin: LONG_HEAD - 30,
    ...(dir === undefined ? {} : { dir }),
    readContract: ({ functionName }) => {
      if (functionName === "bondFor") return 5n;
      if (functionName === "attackCostMicros" || functionName === "roleStake") return room;
      if (functionName === "limitMultiplierBps") return 10_000n;
      return 0n;
    },
  });
  Object.assign(agent.ctx as object, { model: { questions: async () => [DRAFT] } });
  withClient(agent, { listSuggestions: async () => ({ items: [] }), uploadContent: async () => ({ hash: "0x" + "ee".repeat(32) }) });
  Object.assign(agent.ctx.deployment.params as object, {
    securityMultipleBps: 10_000,
    maxMarketPairs: 100,
    creatorExposureMultiple: 1,
    creationWindow: { [cls]: 10 },
    firstUseExtraWindow: 10,
    resultChallengeWindow: { [cls]: 10 },
    maxRounds: 3,
    commitSeconds: 10,
    revealSeconds: 10,
    appealSeconds: 10,
    creationBondBps: 100,
  });
  agent.ctx.state.data.acted["creator.templates"] = [templateIdFor(cls, ("0x" + "00".repeat(32)) as Hex, GENERIC_TEMPLATE_URI)];
  const sent: string[] = [];
  let last = "";
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string; nonce?: number }) => {
      // Without a nonce of its own, a node gives the transaction the count of the pool (the pending count).
      const nonce = request.nonce ?? chain.nonce + (control.pool === undefined ? 0 : 1);
      last = request.functionName;
      sent.push(`${request.functionName}:${nonce}`);
      chain.calls.push("writeContract:" + request.functionName);
      if (nonce < chain.nonce) throw new Error("nonce too low");
      if (request.functionName !== "createMarket") {
        // Any other transaction is mined at once, a few blocks back.
        chain.nonce = nonce + 1;
        chain.nonceHistory.push([chain.head - 3, nonce + 1]);
      } else if (control.pool === nonce) throw new Error("already known");
      else control.create(nonce);
      return "0x" + "dd".repeat(32);
    },
  });
  Object.assign(agent.ctx.publicClient as object, {
    waitForTransactionReceipt: async () =>
      last === "createMarket" ? control.receipt() : { status: "success", logs: [], transactionHash: "0x" + "ee".repeat(32) },
  });
  return Object.assign(agent, { sent });
}
const startNonce = (chain: FakeLogChain) => {
  chain.nonceHistory = [[0, 5]];
  chain.nonce = 5;
};
/** The transaction of the creation lands in the next block. */
const land = (chain: FakeLogChain, control: CreatorControl, nonce: number) => {
  chain.head++;
  chain.add(chain.head, MARKETS, "MarketCreated", { marketId: 3n, creator: ME, specHash: SPEC_HASH });
  chain.nonce = nonce + 1;
  chain.nonceHistory.push([chain.head, nonce + 1]);
  control.pool = undefined;
};
const createsOf = (agent: { sent: string[] }) => agent.sent.filter((w) => w.startsWith("createMarket:"));
const quietCreate = (): CreatorControl => ({
  create: () => {},
  receipt: () => ({ status: "success", logs: [], transactionHash: ("0x" + "ee".repeat(32)) as Hex }),
});
const referenceQuestion = (key: string, reference: { block?: string; time?: number }) => ({
  key,
  spec: { class: "B", title: "Will it rain?", ...RULES, reference },
  closeInSeconds: 60,
  maxPairs: 2,
});
const watchUploads = (agent: FakeAgent) => {
  const uploads: Uint8Array[] = [];
  Object.assign(agent.ctx.client as object, {
    uploadContent: async (bytes: Uint8Array) => {
      uploads.push(bytes);
      return { hash: "0x" + "ee".repeat(32) };
    },
  });
  return uploads;
};

// The room is read in base units of the deployment's collateral, and the pairs are whole units of it.
for (const [label, room, expected] of [
  ["2.5 whole units leave room for 2 pairs", 25n * 10n ** 17n, 2],
  ["half a unit leaves room for none", 5n * 10n ** 17n, 0],
] as const)
  test(`on an 18-decimal vault the creator counts the room in its unit: ${label}`, async () => {
    const chain = new FakeLogChain();
    startNonce(chain);
    const agent = await creatorWithRoom(chain, quietCreate(), undefined, room);
    Object.assign(agent.ctx.deployment as object, {
      collateral: { vault: "0x" + "5a".repeat(20), asset: (agent.ctx.deployment.shared as { busd: string }).busd, decimals: 18, rateWad: "0" },
    });
    // The creator wants 3 pairs: only the room can hold it below that.
    Object.assign(agent.ctx as object, { model: { questions: async () => [{ ...DRAFT, maxPairs: 3 }] } });
    const requests: { functionName: string; args?: unknown[] }[] = [];
    const send = agent.ctx.walletClient.writeContract as unknown as (r: { functionName: string; args?: unknown[] }) => Promise<unknown>;
    Object.assign(agent.ctx.walletClient as object, {
      writeContract: async (request: { functionName: string; args?: unknown[] }) => {
        requests.push(request);
        return send(request);
      },
    });
    await creator(agent.ctx);
    const created = requests.filter((r) => r.functionName === "createMarket");
    if (expected === 0) {
      assert.deepEqual(created, []);
      assert.equal(events(agent, "cap_exhausted").length, 1);
    } else {
      assert.equal(created.length, 1);
      assert.equal((created[0]!.args![0] as { maxPairs: bigint }).maxPairs, BigInt(expected));
    }
  });

test("the creator approves the creation bond and the keeper reward the contract escrows with it", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const control: CreatorControl = {
    create: (nonce) => {
      control.pool = nonce;
    },
    receipt: () => {
      throw new Error("RECEIPT_TIMEOUT");
    },
  };
  const agent = await creatorWithRoom(chain, control);
  Object.assign(agent.ctx.deployment.params as object, { keeperReward: "7" });
  const approved: unknown[][] = [];
  const send = agent.ctx.walletClient.writeContract as unknown as (request: { functionName: string; args?: unknown[] }) => Promise<unknown>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string; args?: unknown[] }) => {
      if (request.functionName === "approve") approved.push(request.args ?? []);
      return send(request);
    },
  });
  await assert.rejects(() => creator(agent.ctx), /RECEIPT_TIMEOUT/);
  assert.equal(approved.length, 1);
  assert.equal(approved[0]![1], 12n, "bondFor answers 5, and the reward adds 7");
});

test("the creator approves the creation bond alone on a generation with no keeper reward (p2-alpha-1)", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const control: CreatorControl = {
    create: (nonce) => {
      control.pool = nonce;
    },
    receipt: () => {
      throw new Error("RECEIPT_TIMEOUT");
    },
  };
  const agent = await creatorWithRoom(chain, control);
  assert.equal((agent.ctx.deployment.params as { keeperReward?: string }).keeperReward, undefined);
  const approved: unknown[][] = [];
  const send = agent.ctx.walletClient.writeContract as unknown as (request: { functionName: string; args?: unknown[] }) => Promise<unknown>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string; args?: unknown[] }) => {
      if (request.functionName === "approve") approved.push(request.args ?? []);
      return send(request);
    },
  });
  await assert.rejects(() => creator(agent.ctx), /RECEIPT_TIMEOUT/);
  assert.equal(approved.length, 1);
  assert.equal(approved[0]![1], 5n, "bondFor answers 5, and there is no reward to add");
});

test("a creation whose receipt times out and lands later is not sent twice: the saved nonce is sent again, and the market is found", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const control: CreatorControl = {
    create: (nonce) => {
      control.pool = nonce;
    },
    receipt: () => {
      throw new Error("RECEIPT_TIMEOUT");
    },
  };
  const agent = await creatorWithRoom(chain, control);
  await assert.rejects(() => creator(agent.ctx), /RECEIPT_TIMEOUT/);
  assert.deepEqual(createsOf(agent), [`createMarket:${CREATE_NONCE}`]);
  assert.equal(savedAttempt(agent)?.txHash, "0x" + "dd".repeat(32), "the hash the node gave is saved before the wait for the receipt");
  // Still in the pool: the same nonce is sent again (the node says it knows it), and nothing else is.
  await creator(agent.ctx);
  assert.equal(chain.callsOf("writeContract:approve"), 1, "no new approval, so no new creation is on its way");
  // Blocks go by and it is still in the pool: the scan passes the head of the failure, and the answer is still "wait".
  chain.head += 5;
  await creator(agent.ctx);
  assert.equal(chain.callsOf("writeContract:approve"), 1);
  // It lands, in a block the scan does not read yet: still nothing new.
  land(chain, control, CREATE_NONCE);
  await creator(agent.ctx);
  assert.equal(events(agent, "market_exists").length, 0);
  chain.head += 3;
  await creator(agent.ctx);
  assert.ok(createsOf(agent).every((w) => w === `createMarket:${CREATE_NONCE}`), `every send of the creation uses its saved nonce: ${createsOf(agent)}`);
  assert.equal(chain.callsOf("writeContract:approve"), 1);
  assert.deepEqual(events(agent, "market_exists").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
});

test("a creation that was sent just before the process died is not sent again by a restart that comes at once", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  let onDisk: Awaited<ReturnType<typeof loadState>> | undefined;
  let dir = "";
  const control: CreatorControl = {
    create: (nonce) => {
      control.pool = nonce;
      throw new Error("PROCESS_DIED");
    },
    receipt: () => ({ status: "success", logs: [], transactionHash: "0x" + "ee".repeat(32) }),
  };
  // The state file as it was at the moment the transaction was sent: nothing is saved after that.
  const first = await creatorWithRoom(chain, control);
  dir = first.dir;
  const write = first.ctx.walletClient.writeContract as unknown as (request: unknown) => Promise<Hex>;
  Object.assign(first.ctx.walletClient as object, {
    writeContract: async (request: { functionName: string }) => {
      if (request.functionName === "createMarket") onDisk = await loadState(dir);
      return write(request);
    },
  });
  await assert.rejects(() => creator(first.ctx), /PROCESS_DIED/);
  await saveState(dir, onDisk!);
  // The transaction is mined in the block after the head, and the process comes back at once.
  land(chain, control, CREATE_NONCE);
  const second = await creatorWithRoom(chain, control, dir);
  await creator(second.ctx);
  assert.deepEqual(createsOf(second).filter((w) => w !== `createMarket:${CREATE_NONCE}`), [], "no creation with another nonce");
  assert.equal(second.sent.filter((w) => w.startsWith("approve")).length, 0, "no new approval");
  assert.equal(events(second, "market_exists").length, 0);
  chain.head += 3;
  await creator(second.ctx);
  assert.deepEqual(createsOf(second).filter((w) => w !== `createMarket:${CREATE_NONCE}`), []);
  assert.deepEqual(events(second, "market_exists").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(second.ctx.state.data.acted["creator.drafts"], ["q1"]);
});

test("a creation that was mined and reverted is dropped once its block is confirmed, and is then retried once with a new nonce", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  let succeed = false;
  const control: CreatorControl = {
    create: (nonce) => {
      if (succeed) land(chain, control, nonce);
      else {
        chain.head++;
        chain.nonce = nonce + 1;
        chain.nonceHistory.push([chain.head, nonce + 1]);
      }
    },
    receipt: () => ({ status: succeed ? "success" : "reverted", logs: [], transactionHash: "0x" + "ee".repeat(32) }),
  };
  const agent = await creatorWithRoom(chain, control);
  await assert.rejects(() => creator(agent.ctx), /CREATE_MARKET_REVERTED/);
  // Its block is not confirmed yet: only the saved nonce is sent again (the node refuses it, as used).
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), [`createMarket:${CREATE_NONCE}`, `createMarket:${CREATE_NONCE}`]);
  assert.equal(events(agent, "create_attempt_dropped").length, 0);
  // Confirmed: the nonce is used and no market has its hash, so a new attempt is made, with a new nonce.
  chain.head += 3;
  succeed = true;
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.deepEqual(createsOf(agent).slice(2), [`createMarket:${CREATE_NONCE + 2}`]);
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
  // A later tick has nothing left to do.
  chain.head += 3;
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 3);
});

// A creation whose estimate reverts is never broadcast. What is saved for it, and when it is given up on,
// must not leave an attempt behind that can never be sent.
type EstimateRequest = { functionName: string; nonce?: number };
/** Makes the gas estimate of a createMarket revert while `when` says so; every other estimate is the fake node's. */
const failCreateEstimate = (agent: FakeAgent, when: (request: EstimateRequest) => boolean) => {
  const estimate = agent.ctx.publicClient.estimateContractGas.bind(agent.ctx.publicClient);
  Object.assign(agent.ctx.publicClient as object, {
    estimateContractGas: (request: EstimateRequest) =>
      request.functionName === "createMarket" && when(request)
        ? Promise.reject(new Error("EXECUTION_REVERTED: InvalidSchedule"))
        : estimate(request as never),
  });
};
/** A saved creation of the draft, as an earlier tick left it: `closeAt` is given in seconds from the head's timestamp. */
const seedAttempt = (agent: FakeAgent, chain: FakeLogChain, attempt: { nonce: number; closeIn: number; txHash?: Hex }) => {
  const closeAt = timestampOf(chain.head) + attempt.closeIn;
  agent.ctx.state.data.intents = {
    "draft:q1": {
      key: DRAFT.key,
      specHash: SPEC_HASH,
      spec: JSON.stringify(DRAFT.spec),
      closeInSeconds: DRAFT.closeInSeconds,
      maxPairs: DRAFT.maxPairs,
      attempt: {
        nonce: attempt.nonce,
        closeAt: String(closeAt),
        proposalDeadline: String(closeAt + 120),
        hardDeadline: String(closeAt + 1000),
        maxPairs: "2",
        ...(attempt.txHash === undefined ? {} : { txHash: attempt.txHash }),
      },
    },
  };
};
const landing = (chain: FakeLogChain): CreatorControl => {
  const control: CreatorControl = {
    create: (nonce) => land(chain, control, nonce),
    receipt: () => ({ status: "success", logs: [], transactionHash: "0x" + "ee".repeat(32) }),
  };
  return control;
};
const savedAttempt = (agent: FakeAgent) => agent.ctx.state.data.intents?.["draft:q1"]?.attempt;

test("a creation whose first gas estimate reverts saves no attempt and says so, and the next tick makes fresh windows", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  let broken = true;
  failCreateEstimate(agent, () => broken);
  await assert.rejects(() => creator(agent.ctx), /InvalidSchedule/);
  assert.equal(savedAttempt(agent), undefined, "nothing was sent, so nothing is saved to be sent again");
  assert.equal((await loadState(agent.dir)).intents?.["draft:q1"]?.attempt, undefined, "and none is on disk");
  assert.deepEqual(createsOf(agent), []);
  broken = false;
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent).length, 1);
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
  assert.equal(events(agent, "create_attempt_unsent").length, 0);
});

test("an attempt that was never sent, whose windows went stale, is dropped with a log line and a fresh creation follows", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  // Saved at nonce 5 (unused) before a send that never happened; its close time is past.
  seedAttempt(agent, chain, { nonce: 5, closeIn: -5 });
  const closeAts: bigint[] = [];
  failCreateEstimate(agent, (request) => {
    if (request.nonce !== 5) closeAts.push(((request as unknown as { args: [{ closeAt: bigint }] }).args[0]).closeAt);
    return request.nonce === 5;
  });
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1);
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.deepEqual(createsOf(agent), [`createMarket:${CREATE_NONCE}`], "the stale one was never sent; the fresh one has a new nonce");
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
  assert.equal(closeAts.length, 1);
  assert.ok(closeAts[0]! > BigInt(timestampOf(chain.head)), "the new attempt carries fresh windows, after the head's time");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
});

test("an unsent attempt whose windows are still valid is kept, said once, and dropped after a bounded number of ticks", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  seedAttempt(agent, chain, { nonce: 5, closeIn: 100_000 });
  failCreateEstimate(agent, (request) => request.nonce === 5);
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1);
  assert.equal(events(agent, "create_attempt_dropped").length, 0, "the windows are valid, so it waits for a while");
  assert.ok(savedAttempt(agent), "the attempt is still saved");
  for (let tick = 0; tick < 10 && savedAttempt(agent)?.nonce === 5; tick++) await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1, "said once");
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
  assert.deepEqual(createsOf(agent), [`createMarket:${CREATE_NONCE}`]);
});

test("an attempt with a recorded hash whose nonce is taken in the pool is never dropped", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  seedAttempt(agent, chain, { nonce: 5, closeIn: -5, txHash: ("0x" + "dd".repeat(32)) as Hex });
  // Unused at the confirmed block, but the pending count has passed it: that transaction may still land.
  chain.nonce = 6;
  failCreateEstimate(agent, (request) => request.nonce === 5);
  for (let tick = 0; tick < 10; tick++) await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 0);
  assert.equal(events(agent, "create_attempt_dropped").length, 0);
  assert.equal(savedAttempt(agent)?.nonce, 5);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(chain.callsOf("writeContract:approve"), 0, "no new creation is on its way");
});

test("an attempt with a recorded hash that the pool lost (its nonce is unused) and whose windows went stale is given up on, and a fresh creation follows", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  seedAttempt(agent, chain, { nonce: 5, closeIn: -5, txHash: ("0x" + "dd".repeat(32)) as Hex });
  failCreateEstimate(agent, (request) => request.nonce === 5);
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1);
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.deepEqual(createsOf(agent), [`createMarket:${CREATE_NONCE}`], "the stale one was not sent again; the fresh one is");
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
});

test("an attempt with a recorded hash that the pool lost, with windows still valid, is kept for a bounded number of ticks and then given up on", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  seedAttempt(agent, chain, { nonce: 5, closeIn: 100_000, txHash: ("0x" + "dd".repeat(32)) as Hex });
  failCreateEstimate(agent, (request) => request.nonce === 5);
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1);
  assert.equal(events(agent, "create_attempt_dropped").length, 0, "the windows are valid, so it waits for a while");
  for (let tick = 0; tick < 10 && savedAttempt(agent)?.nonce === 5; tick++) await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_unsent").length, 1, "said once");
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
});

test("a save that fails before the first broadcast leaves no attempt in memory, so no tick sends the creation without its durable record", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  const save = agent.ctx.state.save.bind(agent.ctx.state);
  let broken = true;
  Object.assign(agent.ctx.state as object, {
    save: async () => {
      if (broken && savedAttempt(agent) !== undefined) throw new Error("ENOSPC");
      return save();
    },
  });
  await assert.rejects(() => creator(agent.ctx), /ENOSPC/);
  assert.equal(savedAttempt(agent), undefined, "the attempt that could not be saved is not kept in memory");
  assert.deepEqual(createsOf(agent), [], "nothing was broadcast");
  // The disk is still broken on the next tick: still nothing is sent.
  await assert.rejects(() => creator(agent.ctx), /ENOSPC/);
  assert.deepEqual(createsOf(agent), []);
  // The disk works again: a normal creation follows.
  broken = false;
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent).length, 1);
  assert.deepEqual(events(agent, "market_created").map((l) => l.specHash), [SPEC_HASH]);
});

test("an attempt whose nonce is taken in the pool is never dropped for being unsent", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, landing(chain));
  seedAttempt(agent, chain, { nonce: 5, closeIn: -5 });
  // Unused at the confirmed block, but the pending count has passed it: a transaction holds the nonce.
  chain.nonce = 6;
  failCreateEstimate(agent, (request) => request.nonce === 5);
  for (let tick = 0; tick < 10; tick++) await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_dropped").length, 0);
  assert.equal(savedAttempt(agent)?.nonce, 5);
  assert.equal(chain.callsOf("writeContract:approve"), 0);
});

// ---- the juror's recovery of a re-sent vote ----

const NOW = () => timestampOf(LONG_HEAD);
const invalidVote = (functionName: string) =>
  new ContractFunctionRevertedError({
    abi: agentAbi.resolution,
    functionName,
    data: encodeErrorResult({ abi: agentAbi.resolution, errorName: "InvalidVote" }),
  });
/** A node that refuses `functionName` for one dispute, as the chain does for a vote that exists already. */
const refuse = (agent: FakeAgent, functionName: string, disputeId: bigint, error: Error) => {
  const estimate = agent.ctx.publicClient.estimateContractGas.bind(agent.ctx.publicClient);
  Object.assign(agent.ctx.publicClient as object, {
    estimateContractGas: (request: { functionName: string; args?: unknown[] }) =>
      request.functionName === functionName && request.args?.[0] === disputeId ? Promise.reject(error) : estimate(request as never),
  });
};
/** A juror with disputes in round 1. A dispute's commit window ends at `commitEnds[id]` (10 seconds ago when absent); reveals close 110 seconds after that. */
function voteAgent(chain: FakeLogChain, options: { origin: number; confirmations?: number; commitEnds?: Record<string, number> }) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin: options.origin,
    ...(options.confirmations === undefined ? {} : { confirmations: options.confirmations }),
    readContract: ({ functionName, args }) => {
      if (functionName === "getDispute") {
        const commitEnd = options.commitEnds?.[String((args as bigint[])[0])] ?? NOW() - 10;
        return [
          { marketId: 5n, challenger: OTHER, bond: 1n, kind: 1, ground: 0, evidenceHash: "0x00", settled: false, timedOut: false, currentRound: 1n, appealRound: 0, lastBond: 1n },
          { snapshotAt: 0n, commitEnd: BigInt(commitEnd), revealEnd: BigInt(commitEnd + 110), appealEnd: BigInt(commitEnd + 210), committers: 3n, settled: false, restarted: false, leadingChoice: 0 },
        ];
      }
      return 0n;
    },
  }).then((agent) => {
    withClient(agent, { listMarkets: async () => ({ items: [], next: null }) });
    return agent;
  });
}
const SALT_A = "1:0x" + "ab".repeat(32);
const SALT_B = "0:0x" + "cd".repeat(32);

test("a re-sent reveal that gets InvalidVote while the scan of its reveals lags defers only that vote, and the other reveal goes out", async () => {
  const chain = new FakeLogChain();
  // Both scans are 3 million blocks behind: whether the reveal of dispute 7 landed is not known.
  const agent = await voteAgent(chain, { origin: START_BLOCK });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1", "8:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  agent.ctx.state.data.salts["juror:8:1"] = SALT_B;
  refuse(agent, "revealVote", 7n, invalidVote("revealVote"));
  await juror(agent.ctx);
  assert.equal(chain.callsOf("writeContract:revealVote"), 1, "the reveal of dispute 8 went out");
  assert.deepEqual(agent.ctx.state.data.acted["juror.revealed"], ["8:1"], "dispute 7 is not marked revealed before its event is found");
});

test("a re-sent commit that gets InvalidVote while the scan of its commits lags defers only that vote, and the other commit goes out", async () => {
  const chain = new FakeLogChain();
  const agent = await voteAgent(chain, { origin: START_BLOCK, commitEnds: { "7": NOW() + 100, "8": NOW() + 100 } });
  withClient(agent, {
    listMarkets: async ({ state }: { state: string }) => ({
      items: state === "DISPUTED" ? [{ market: { marketId: "5", creationChallenged: false }, spec: { ok: false } }] : [],
      next: null,
    }),
    listDisputes: async () => ({
      items: [
        { disputeId: "7", settled: false },
        { disputeId: "8", settled: false },
      ],
    }),
  });
  // A salt is saved for each and no landing is recorded: both commitments are sent again.
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  agent.ctx.state.data.salts["juror:8:1"] = SALT_B;
  refuse(agent, "commitVote", 7n, invalidVote("commitVote"));
  await juror(agent.ctx);
  assert.equal(chain.callsOf("writeContract:commitVote"), 1, "the commit of dispute 8 went out");
  assert.deepEqual(agent.ctx.state.data.acted["juror.committed"], ["8:1"]);
});

test("a re-sent reveal that the chain refuses and whose scan is complete and finds nothing still fails", async () => {
  const chain = new FakeLogChain();
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 50 });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  refuse(agent, "revealVote", 7n, invalidVote("revealVote"));
  await assert.rejects(() => juror(agent.ctx), (error: Error) => error instanceof ContractFunctionRevertedError);
});

test("with a confirmation depth a refused re-send waits for the unconfirmed tail, and fails once the scan has passed the blocks it could be in", async () => {
  const chain = new FakeLogChain();
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 50, confirmations: 3 });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  refuse(agent, "revealVote", 7n, invalidVote("revealVote"));
  // The reveal may be in one of the last three blocks: this tick waits.
  await juror(agent.ctx);
  assert.deepEqual(actedList(agent, "juror.revealed"), []);
  chain.head += 4;
  await assert.rejects(() => juror(agent.ctx), (error: Error) => error instanceof ContractFunctionRevertedError);
});

test("a refused re-send that waits for a lagging scan counts the blocks from its first refusal, not from the scan's catching up", async () => {
  const chain = new FakeLogChain();
  // The scan of the reveals is five chunks behind: the first tick reads three, the second the rest.
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 1_000, confirmations: 3 });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  refuse(agent, "revealVote", 7n, invalidVote("revealVote"));
  await juror(agent.ctx);
  assert.deepEqual(actedList(agent, "juror.revealed"), []);
  // Ten blocks later the scan is level, and has read past the head of the first refusal without finding the reveal.
  chain.head += 10;
  await assert.rejects(() => juror(agent.ctx), (error: Error) => error instanceof ContractFunctionRevertedError);
});

test("a failed recovery read for one re-sent reveal defers only that vote, and the other due reveal still goes out", async () => {
  const chain = new FakeLogChain();
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 50 });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1", "8:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  agent.ctx.state.data.salts["juror:8:1"] = SALT_B;
  refuse(agent, "revealVote", 7n, invalidVote("revealVote"));
  // The read of its own reveals fails (a rate limit), so what the chain says about vote 7 is not known.
  failReadsOf(agent, "VoteRevealed", new Error("socket hang up"));
  await juror(agent.ctx);
  assert.equal(chain.callsOf("writeContract:revealVote"), 1, "the reveal of dispute 8 went out");
  assert.deepEqual(agent.ctx.state.data.acted["juror.revealed"], ["8:1"], "dispute 7 is not marked revealed");
  assert.equal(events(agent, "vote_deferred").length, 1, "the deferral is said once");
});

// ---- the order of a juror's tick ----

test("a juror reveals the commitments it knows before it reads the chain's events", async () => {
  const chain = new FakeLogChain();
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 50 });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  const order: string[] = [];
  const read = agent.ctx.publicClient.getContractEvents.bind(agent.ctx.publicClient);
  Object.assign(agent.ctx.publicClient as object, {
    getContractEvents: (query: { eventName: string }) => {
      order.push("scan");
      return read(query as never);
    },
  });
  const write = agent.ctx.walletClient.writeContract as unknown as (r: { functionName: string }) => Promise<Hex>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: (request: { functionName: string }) => {
      order.push(request.functionName);
      return write(request);
    },
  });
  await juror(agent.ctx);
  assert.ok(order.includes("revealVote") && order.includes("scan"));
  assert.ok(order.indexOf("revealVote") < order.indexOf("scan"), `the reveal comes first: ${order.join(",")}`);
});

test("after the catch-up scans a juror reveals again with fresh chain time, so a window that opened during the scans is not missed", async () => {
  const chain = new FakeLogChain();
  // Dispute 8's reveal window opens 100 seconds after the tick starts.
  const agent = await voteAgent(chain, { origin: LONG_HEAD - 50, commitEnds: { "8": NOW() + 100 } });
  agent.ctx.state.data.acted["juror.committed"] = ["7:1", "8:1"];
  agent.ctx.state.data.salts["juror:7:1"] = SALT_A;
  agent.ctx.state.data.salts["juror:8:1"] = SALT_B;
  // The scans take long: 100 blocks of 2 seconds arrive while they run.
  const read = agent.ctx.publicClient.getContractEvents.bind(agent.ctx.publicClient);
  let arrived = false;
  Object.assign(agent.ctx.publicClient as object, {
    getContractEvents: (query: { eventName: string }) => {
      if (!arrived) chain.head += 100;
      arrived = true;
      return read(query as never);
    },
  });
  await juror(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["juror.revealed"], ["7:1", "8:1"]);
  assert.equal(chain.callsOf("writeContract:revealVote"), 2, "each reveal is sent once");
});

// ---- the votes of a restarted round share the pool of the rounds before it ----

/** Records the votes a juror settles as "<dispute>:<round>:<juror>". */
function recordSettlements(agent: FakeAgent) {
  const settled: string[] = [];
  const write = agent.ctx.walletClient.writeContract as unknown as (r: { functionName: string }) => Promise<Hex>;
  Object.assign(agent.ctx.walletClient as object, {
    writeContract: (request: { functionName: string; args?: unknown[] }) => {
      if (request.functionName === "settleVote") settled.push((request.args ?? []).map(String).join(":"));
      return write(request);
    },
  });
  return settled;
}

test("a juror whose first vote is in a restarted round reads the votes from the first round of its level, and settles the non-revealers of the rounds before", async () => {
  const chain = new FakeLogChain();
  const levelStart = LONG_HEAD - 9 * RANGE;
  const secondRound = levelStart + 3 * RANGE;
  const myRound = levelStart + 6 * RANGE;
  // Rounds 1 and 2 were restarted; THIRD committed in round 1 and never revealed, OTHER in round 2.
  chain.add(levelStart + 30, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 1n, juror: THIRD, weight: 1n });
  chain.add(secondRound + 30, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 2n, juror: OTHER, weight: 1n });
  chain.add(myRound + 30, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 3n, juror: ME, weight: 1n });
  // A vote of a lower appeal level has its own pool and is none of this juror's business.
  chain.add(levelStart - 3 * RANGE, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 0n, juror: OTHER, weight: 1n });
  const rounds = [
    { round: 0, level: 0, snapshotAt: timestampOf(levelStart - 4 * RANGE) },
    { round: 1, level: 1, snapshotAt: timestampOf(levelStart) },
    { round: 2, level: 1, snapshotAt: timestampOf(secondRound) },
    { round: 3, level: 1, snapshotAt: timestampOf(myRound) },
  ];
  const agent = await jurorAgent(chain, LONG_HEAD - 50, { settled: true, currentRound: 3n }, rounds);
  agent.ctx.state.data.acted["juror.committed"] = ["7:3"];
  agent.ctx.state.data.acted[ROUND_START] = [`7:${timestampOf(myRound)}`];
  const settled = recordSettlements(agent);
  for (let i = 0; i < 8; i++) await juror(agent.ctx);
  const voteReads = chain.reads.filter((r) => r.eventName === "VoteCommitted" && r.args?.disputeId === 7n);
  assert.equal(Math.min(...voteReads.map((r) => r.fromBlock)), levelStart, "from the first round of the level, not from the juror's own round");
  assert.deepEqual([...settled].sort(), [`7:1:${THIRD}`, `7:2:${OTHER}`, `7:3:${ME}`].sort());
});

test("the votes of a dispute are read from the juror's own round when no earlier round shares its level", async () => {
  const chain = new FakeLogChain();
  const levelStart = LONG_HEAD - 6 * RANGE;
  chain.add(levelStart + 30, RESOLUTION, "VoteCommitted", { disputeId: 7n, round: 2n, juror: ME, weight: 1n });
  const rounds = [
    { round: 1, level: 0, snapshotAt: timestampOf(levelStart - 5 * RANGE) },
    { round: 2, level: 1, snapshotAt: timestampOf(levelStart) },
  ];
  const agent = await jurorAgent(chain, LONG_HEAD - 50, { settled: true, currentRound: 2n }, rounds);
  agent.ctx.state.data.acted["juror.committed"] = ["7:2"];
  agent.ctx.state.data.acted[ROUND_START] = [`7:${timestampOf(levelStart)}`];
  for (let i = 0; i < 4; i++) await juror(agent.ctx);
  const voteReads = chain.reads.filter((r) => r.eventName === "VoteCommitted" && r.args?.disputeId === 7n);
  assert.equal(Math.min(...voteReads.map((r) => r.fromBlock)), levelStart);
});

test("a reference equal to the head is refused before createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  const reference = { block: String(chain.head), time: timestampOf(chain.head) };
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("equal", reference)] } });
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(uploads.length, 0);
  const logged = events(agent, "reference_past");
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.code, "REFERENCE_IN_THE_PAST");
});

test("a reference one past the head reaches createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  const reference = { block: String(chain.head + 1), time: timestampOf(chain.head) + 1 };
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("next", reference)] } });
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(events(agent, "reference_past").length, 0);
});

test("a past reference does not keep a later draft from createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  const past = referenceQuestion("past", { block: String(chain.head), time: timestampOf(chain.head) });
  const future = referenceQuestion("future", {
    block: String(chain.head + 1),
    time: timestampOf(chain.head) + 1,
  });
  Object.assign(agent.ctx as object, { model: { questions: async () => [past, future] } });
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(events(agent, "reference_past").length, 1);
  assert.equal(events(agent, "reference_past")[0]?.key, "past");
  const callsBefore = chain.calls.length;
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1, "the later draft is not created again");
  assert.equal(events(agent, "reference_past").length, 1, "the past intent is reported once, not on every tick");
  assert.deepEqual(chain.calls.slice(callsBefore), [], "a known past intent costs no more chain reads");
  assert.ok(agent.ctx.state.data.intents?.["draft:past"], "the saved intent stays pending");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["future"]);
});

/** A saved unresolved creation whose spec carries `reference`. Nonce 5 is unused after `startNonce`. */
const seedReferencedAttempt = (agent: FakeAgent, chain: FakeLogChain, reference: { block?: string; time?: number }) => {
  const spec = { class: "B", title: "Will it rain?", ...RULES, reference };
  const text = JSON.stringify(spec);
  const closeAt = timestampOf(chain.head) + 100_000;
  const intent = {
    key: DRAFT.key,
    specHash: keccak256(new TextEncoder().encode(text)),
    spec: text,
    closeInSeconds: DRAFT.closeInSeconds,
    maxPairs: DRAFT.maxPairs,
    attempt: {
      nonce: 5,
      closeAt: String(closeAt),
      proposalDeadline: String(closeAt + 120),
      hardDeadline: String(closeAt + 1000),
      maxPairs: "2",
    },
  };
  agent.ctx.state.data.intents = { "draft:q1": intent };
  return intent;
};

/** Reads of the latest block: that is the head the past check uses. */
const watchLatest = (chain: FakeLogChain) => {
  const reads: string[] = [];
  const getBlock = chain.getBlock.bind(chain);
  chain.getBlock = (query: { blockNumber?: bigint; blockTag?: string } = {}) => {
    if (query.blockNumber === undefined) reads.push(query.blockTag ?? "latest");
    return getBlock(query);
  };
  return reads;
};

const createMarketCalls = (chain: FakeLogChain) => chain.calls.filter((call) => call.endsWith(":createMarket"));

test("a saved createMarket attempt with a past reference logs reference_past and sends nothing", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const reference = { block: String(chain.head), time: timestampOf(chain.head) };
  const before = structuredClone(seedReferencedAttempt(agent, chain, reference));
  await creator(agent.ctx);
  assert.deepEqual(createMarketCalls(chain), [], "a past saved attempt must not estimate or broadcast createMarket");
  const logged = events(agent, "reference_past");
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.code, "REFERENCE_IN_THE_PAST");
  assert.equal(logged[0]?.key, "q1");
  assert.deepEqual(agent.ctx.state.data.intents?.["draft:q1"], before, "the intent, nonce and attempt stay");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"] ?? [], []);
});

test("a past saved attempt does not keep a later draft of the same tick from createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  const reference = { block: String(chain.head), time: timestampOf(chain.head) };
  const before = structuredClone(seedReferencedAttempt(agent, chain, reference));
  const later = referenceQuestion("later", { block: String(chain.head + 1), time: timestampOf(chain.head) + 1 });
  Object.assign(agent.ctx as object, { model: { questions: async () => [later] } });
  await creator(agent.ctx);
  assert.equal(events(agent, "reference_past").length, 1);
  assert.equal(events(agent, "reference_past")[0]?.key, "q1");
  assert.equal(createsOf(agent).length, 1, "the later draft reaches createMarket in the same tick");
  assert.equal(uploads.length, 1);
  assert.deepEqual(agent.ctx.state.data.intents?.["draft:q1"], before, "the past attempt stays untouched");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["later"]);
});

test("a saved createMarket attempt whose market is already in the event scan returns exists and skips the past check", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const reference = { block: String(chain.head), time: timestampOf(chain.head) };
  const intent = seedReferencedAttempt(agent, chain, reference);
  chain.add(chain.head - 10, MARKETS, "MarketCreated", { marketId: 3n, creator: ME, specHash: intent.specHash });
  const latest = watchLatest(chain);
  await creator(agent.ctx);
  assert.deepEqual(events(agent, "market_exists").map((line) => line.specHash), [intent.specHash]);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
  assert.equal(events(agent, "reference_past").length, 0);
  assert.deepEqual(latest, [], "the past check reads the latest block, and this tick does not");
  assert.deepEqual(createMarketCalls(chain), []);
});

test("a saved createMarket attempt with a reference one past the head is sent again", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const reference = { block: String(chain.head + 1), time: timestampOf(chain.head) + 1 };
  seedReferencedAttempt(agent, chain, reference);
  await creator(agent.ctx);
  assert.equal(events(agent, "reference_past").length, 0);
  assert.equal(chain.callsOf("estimateContractGas:createMarket"), 1);
  assert.deepEqual(createsOf(agent), ["createMarket:5"]);
  assert.equal(savedAttempt(agent)?.nonce, 5, "the resend keeps the saved nonce");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"] ?? [], []);
});

test("an attempt that was just sent again waits, even when the node's pending count does not show it yet", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  // Stale windows: an attempt that could not be sent would be given up on at once.
  seedAttempt(agent, chain, { nonce: 5, closeIn: -5 });
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), ["createMarket:5"]);
  assert.equal(events(agent, "create_attempt_unsent").length, 0);
  assert.equal(events(agent, "create_attempt_dropped").length, 0);
  assert.equal(savedAttempt(agent)?.nonce, 5);
});

test("after an attempt is dropped, a past reference is refused before anything is uploaded or approved", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  seedReferencedAttempt(agent, chain, { block: String(chain.head), time: timestampOf(chain.head) });
  // Nonce 5 went to something else: the attempt is dropped, and nothing was checked before that.
  chain.nonceHistory = [[0, 6]];
  chain.nonce = 6;
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.equal(events(agent, "reference_past").length, 1);
  assert.equal(uploads.length, 0);
  assert.deepEqual(agent.sent, [], "no bond is approved for it");
});

// ---- reference check: once per intent, at the send, typed, validated, and only when there is one ----

const latestReads = (chain: FakeLogChain) => chain.callsOf("getBlock");
const pastAt = (chain: FakeLogChain) => ({ block: String(chain.head), time: timestampOf(chain.head) });
const nextAt = (chain: FakeLogChain) => ({ block: String(chain.head + 1), time: timestampOf(chain.head) + 1 });

test("a past saved attempt is reported once, and a later tick still finds its market when it landed anyway", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const intent = seedReferencedAttempt(agent, chain, pastAt(chain));
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.equal(events(agent, "reference_past").length, 1, "reported once, not on every tick");
  assert.deepEqual(createMarketCalls(chain), []);
  // The transaction was sent while the reference was still ahead and lands after it: the market is found and the item is done.
  chain.head += 5;
  chain.add(chain.head - 4, MARKETS, "MarketCreated", { marketId: 3n, creator: ME, specHash: intent.specHash });
  for (let i = 0; i < 3; i++) await creator(agent.ctx);
  assert.deepEqual(events(agent, "market_exists").map((line) => line.specHash), [intent.specHash]);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["q1"]);
  assert.equal(agent.ctx.state.data.intents?.["draft:q1"], undefined);
});

test("a reference that becomes past after the first check is refused right before createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const reference = nextAt(chain);
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("late", reference)] } });
  // Registering, uploading and approving take time: the head reaches the reference while the creator is busy.
  const uploads: Uint8Array[] = [];
  Object.assign(agent.ctx.client as object, {
    uploadContent: async (bytes: Uint8Array) => {
      uploads.push(bytes);
      chain.head += 1;
      return { hash: "0x" + "ee".repeat(32) };
    },
  });
  await creator(agent.ctx);
  assert.equal(uploads.length, 1, "the first check passed and the spec was uploaded");
  assert.deepEqual(createsOf(agent), [], "createMarket is not broadcast");
  assert.equal(chain.callsOf("estimateContractGas:createMarket"), 0, "nor estimated");
  const logged = events(agent, "reference_past");
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.key, "late");
  assert.equal(logged[0]?.code, "REFERENCE_IN_THE_PAST");
  const kept = agent.ctx.state.data.intents?.["draft:late"];
  assert.ok(kept, "the intent stays pending");
  assert.equal(kept.attempt, undefined, "no attempt is saved for a creation that is not sent");
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"] ?? [], []);
});

test("an error that only carries the message REFERENCE_IN_THE_PAST is not taken for a past reference", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("odd", nextAt(chain))] } });
  Object.assign(agent.ctx.client as object, {
    uploadContent: async () => {
      throw new Error("REFERENCE_IN_THE_PAST");
    },
  });
  await assert.rejects(() => creator(agent.ctx), /REFERENCE_IN_THE_PAST/);
  assert.equal(events(agent, "reference_past").length, 0);
});

test("a latest block without a number fails closed: nothing is uploaded or created, and the next tick tries again", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("blind", nextAt(chain))] } });
  const getBlock = chain.getBlock.bind(chain);
  let blind = true;
  chain.getBlock = (async (query: { blockNumber?: bigint; blockTag?: string } = {}) => {
    const block = await getBlock(query);
    return blind && query.blockNumber === undefined ? { ...block, number: null } : block;
  }) as never;
  await creator(agent.ctx);
  assert.equal(uploads.length, 0);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(events(agent, "reference_unchecked").length, 1);
  assert.ok(agent.ctx.state.data.intents?.["draft:blind"], "the intent stays pending");
  blind = false;
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1, "once the head is known and the reference is ahead, it is created");
  assert.equal(events(agent, "reference_past").length, 0);
});

test("a latest block without a timestamp fails closed too", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("blind", { time: timestampOf(chain.head) + 1 })] } });
  const getBlock = chain.getBlock.bind(chain);
  chain.getBlock = (async (query: { blockNumber?: bigint; blockTag?: string } = {}) => {
    const block = await getBlock(query);
    return query.blockNumber === undefined ? { ...block, timestamp: undefined } : block;
  }) as never;
  await creator(agent.ctx);
  assert.equal(uploads.length, 0);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(events(agent, "reference_unchecked").length, 1);
});

for (const [label, reference] of [
  ["a block that is not a number", { block: "abc" }],
  ["a block above uint256", { block: (2n ** 256n).toString() }],
  ["a negative time", { time: -1 }],
  ["an empty reference", {}],
  ["an unknown key", { block: "1", extra: 1 }],
] as const) {
  test(`a saved intent whose reference is malformed (${label}) is logged and skipped, and the tick goes on`, async () => {
    const chain = new FakeLogChain();
    startNonce(chain);
    const agent = await creatorWithRoom(chain, quietCreate());
    const uploads = watchUploads(agent);
    const bad = referenceQuestion("bad", reference as never);
    const text = JSON.stringify(bad.spec);
    agent.ctx.state.data.intents = {
      "draft:bad": {
        key: "bad",
        specHash: keccak256(new TextEncoder().encode(text)),
        spec: text,
        closeInSeconds: 60,
        maxPairs: 2,
      },
    };
    const later = referenceQuestion("later", nextAt(chain));
    Object.assign(agent.ctx as object, { model: { questions: async () => [later] } });
    await creator(agent.ctx);
    await creator(agent.ctx);
    const logged = events(agent, "reference_invalid");
    assert.equal(logged.length, 1, "reported once");
    assert.equal(logged[0]?.key, "bad");
    assert.equal(logged[0]?.code, "REFERENCE_INVALID");
    assert.equal(createsOf(agent).length, 1, "the later draft is created");
    assert.equal(uploads.length, 1);
    assert.ok(agent.ctx.state.data.intents?.["draft:bad"], "the saved intent stays pending");
  });
}

test("a saved attempt whose reference is malformed sends nothing and keeps its attempt", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const before = structuredClone(seedReferencedAttempt(agent, chain, { block: "abc" }));
  await creator(agent.ctx);
  assert.deepEqual(createMarketCalls(chain), []);
  assert.equal(events(agent, "reference_invalid").length, 1);
  assert.deepEqual(agent.ctx.state.data.intents?.["draft:q1"], before);
});

test("a spec with no reference never reads the latest block for the reference check", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(latestReads(chain), 1, "only the read of the chain time that the schedule is counted from");
});

test("a past item with no room is reported as reference_past, not cap_exhausted", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  Object.assign(agent.ctx.deployment.params as object, { maxMarketPairs: 0 });
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("full", pastAt(chain))] } });
  await creator(agent.ctx);
  assert.equal(events(agent, "reference_past").length, 1);
  assert.equal(events(agent, "cap_exhausted").length, 0);
  assert.deepEqual(createsOf(agent), []);
});

test("a time-only reference at the head is past, and one after it reaches createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  const past = referenceQuestion("past", { time: timestampOf(chain.head) });
  const ahead = referenceQuestion("ahead", { time: timestampOf(chain.head) + 1 });
  Object.assign(agent.ctx as object, { model: { questions: async () => [past, ahead] } });
  await creator(agent.ctx);
  assert.deepEqual(events(agent, "reference_past").map((line) => line.key), ["past"]);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(uploads.length, 1);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["ahead"]);
});

test("a block reference at the top of uint256 is ahead of any head and reaches createMarket", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const huge = (2n ** 256n - 1n).toString();
  Object.assign(agent.ctx as object, { model: { questions: async () => [referenceQuestion("huge", { block: huge })] } });
  await creator(agent.ctx);
  assert.equal(events(agent, "reference_past").length, 0);
  assert.equal(events(agent, "reference_invalid").length, 0);
  assert.equal(createsOf(agent).length, 1);
});

// ---- a spec whose texts disagree about its threshold is never created ----

const thresholdQuestion = (key: string, title: string) => ({
  key,
  spec: {
    ...BASE,
    class: "B",
    title,
    question: "Will the price be greater than or equal to 47000 at closeAt?",
    resolution: { yes: "The price is >= 47000.", no: "The price is < 47000." },
  },
  closeInSeconds: 60,
  maxPairs: 2,
});

test("a draft whose title excludes the threshold its rules include is reported once, saved nowhere and does not stop the next one", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  let title = "Will the price be above $47,000?";
  Object.assign(agent.ctx as object, {
    model: { questions: async () => [thresholdQuestion("price", title), thresholdQuestion("good", "Will the price be at least $47,000?")] },
  });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["good"]);
  assert.equal(uploads.length, 1);
  assert.equal(createsOf(agent).length, 1);
  const logged = events(agent, "spec_inconsistent");
  assert.equal(logged.length, 1, "said once, not on every tick");
  assert.equal(logged[0]?.key, "price");
  assert.deepEqual(logged[0]?.conflicts, [{ threshold: 47000, inclusive: ["question", "resolution.yes", "resolution.no"], strict: ["title"] }]);
  assert.equal(agent.ctx.state.data.intents?.["draft:price"], undefined, "no bytes are frozen, so a corrected draft can follow");

  title = "Will the price be $47,000 or more?";
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 2, "the corrected draft is created");
});

test("a suggestion the model can only write up inconsistently is not claimed", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const claims: string[] = [];
  withClient(agent, {
    listSuggestions: async () => ({ items: [{ id: SUGGESTION, text: "BTC above 47000?" }] }),
    claimSuggestion: async (id: string) => void claims.push(id),
  });
  Object.assign(agent.ctx as object, {
    model: { questions: async () => [], fromSuggestion: async () => thresholdQuestion("price", "Will the price be above $47,000?") },
  });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(claims, []);
  assert.equal(events(agent, "spec_inconsistent").length, 1);
  assert.deepEqual(createsOf(agent), []);
});

test("a suggestion claimed earlier is not created while its write-up is inconsistent, and is once it is corrected", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  withClient(agent, {
    listSuggestions: async () => ({ items: [] }),
    getSuggestion: async () => ({ text: "BTC above 47000?" }),
    uploadContent: async () => ({ hash: "0x" + "ee".repeat(32) }),
  });
  agent.ctx.state.data.acted["creator.claimed"] = [SUGGESTION];
  let title = "Will the price be above $47,000?";
  Object.assign(agent.ctx as object, { model: { questions: async () => [], fromSuggestion: async () => thresholdQuestion("price", title) } });
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(events(agent, "spec_inconsistent").length, 1);
  title = "Will the price be at least $47,000?";
  await creator(agent.ctx);
  assert.equal(createsOf(agent).length, 1);
});

// ---- a spec over the size limit is never created: the API would list its market without a readable spec ----

/** A readable question whose spec, as uploaded, is `bytes` long: its source URL is padded, as no other text may be that long. */
const sizedQuestion = (key: string, bytes: number) => {
  const specOf = (padding: number) => ({
    ...BASE,
    class: "B",
    title: "Will the fixture happen?",
    // The first character is 3 bytes in UTF-8, so a count of characters falls short of the limit.
    question: "\u6e2c: will it happen?",
    resolution: { yes: "It happened.", no: "It did not." },
    sources: ["https://example.com/" + "a".repeat(padding)],
  });
  const spec = specOf(bytes - Buffer.byteLength(JSON.stringify(specOf(0))));
  assert.equal(Buffer.byteLength(JSON.stringify(spec)), bytes);
  return { key, spec, closeInSeconds: 60, maxPairs: 2 };
};

test("a draft over the size limit is reported once, saved nowhere and does not stop the next one", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  Object.assign(agent.ctx as object, {
    model: { questions: async () => [sizedQuestion("large", MARKET_SPEC_MAX_BYTES + 1), sizedQuestion("largest", MARKET_SPEC_MAX_BYTES)] },
  });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["largest"]);
  assert.equal(uploads.length, 1);
  assert.equal(createsOf(agent).length, 1);
  const logged = events(agent, "spec_unreadable");
  assert.equal(logged.length, 1, "said once, not on every tick");
  assert.equal(logged[0]?.key, "large");
  assert.match(String(logged[0]?.reason), /^SPEC_TOO_LARGE: 8193 bytes/);
  assert.equal(agent.ctx.state.data.intents?.["draft:large"], undefined);
});

/** What an agent without the size check saved for `sizedQuestion(key, bytes)`. */
const savedLarge = (key: string) => {
  const { spec, closeInSeconds, maxPairs } = sizedQuestion(key, MARKET_SPEC_MAX_BYTES + 1);
  const text = JSON.stringify(spec);
  return { key, specHash: keccak256(new TextEncoder().encode(text)), spec: text, closeInSeconds, maxPairs };
};

test("a saved intent over the size limit that was never sent is reported once and does not stop the next one", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  agent.ctx.state.data.intents = { "draft:old": savedLarge("old") };
  Object.assign(agent.ctx as object, { model: { questions: async () => [sizedQuestion("next", 500)] } });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["next"]);
  assert.equal(uploads.length, 1);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(events(agent, "spec_unreadable").length, 1);
  assert.equal(events(agent, "spec_unreadable")[0]?.key, "old");
});

test("a saved attempt over the size limit is still sent again: its transaction may be in the pool", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const { attempt } = seedReferencedAttempt(agent, chain, nextAt(chain));
  agent.ctx.state.data.intents = { "draft:old": { ...savedLarge("old"), attempt } };
  Object.assign(agent.ctx as object, { model: { questions: async () => [] } });
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), ["createMarket:5"]);
  assert.equal(events(agent, "spec_unreadable").length, 0);
});

test("an attempt over the size limit whose nonce went to a reverted creation is dropped and not made again", async () => {
  const chain = new FakeLogChain();
  const agent = await creatorWithRoom(chain, quietCreate());
  const { attempt } = seedReferencedAttempt(agent, chain, nextAt(chain));
  agent.ctx.state.data.intents = { "draft:old": { ...savedLarge("old"), attempt } };
  // The nonce of the attempt is used, and no market of this creator has its hash.
  chain.nonceHistory = [[0, attempt.nonce + 1]];
  chain.nonce = attempt.nonce + 1;
  Object.assign(agent.ctx as object, { model: { questions: async () => [] } });
  await creator(agent.ctx);
  assert.equal(events(agent, "create_attempt_dropped").length, 1);
  assert.equal(events(agent, "spec_unreadable").length, 1);
  assert.deepEqual(createsOf(agent), []);
});

test("a suggestion whose write-up is over the size limit only with its suggestionId is neither claimed nor created", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const claims: string[] = [];
  withClient(agent, {
    listSuggestions: async () => ({ items: [{ id: SUGGESTION, text: "Will it happen?" }] }),
    getSuggestion: async () => ({ text: "Will it happen?" }),
    claimSuggestion: async (id: string) => void claims.push(id),
  });
  Object.assign(agent.ctx as object, {
    model: { questions: async () => [], fromSuggestion: async () => sizedQuestion("large", MARKET_SPEC_MAX_BYTES) },
  });
  await creator(agent.ctx);
  assert.deepEqual(claims, []);
  // One claimed by an earlier version of the agent.
  agent.ctx.state.data.acted["creator.claimed"] = [SUGGESTION];
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(agent.ctx.state.data.intents?.[`suggestion:${SUGGESTION}`], undefined, "no bytes are frozen, so a corrected write-up can follow");
  assert.equal(events(agent, "spec_unreadable").length, 1);
});

// ---- nor is one that breaks another rule of the schema ----

/** A question whose title is `length` characters long; a spec may have 200. */
const titledQuestion = (key: string, length: number) => {
  const question = sizedQuestion(key, 500);
  return { ...question, spec: { ...question.spec, title: "t".repeat(length) } };
};

test("a draft the schema refuses is reported once with the reason, saved nowhere, and taken once it is corrected", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const uploads = watchUploads(agent);
  let length = 201;
  Object.assign(agent.ctx as object, { model: { questions: async () => [titledQuestion("long", length), titledQuestion("good", 200)] } });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["good"]);
  assert.equal(uploads.length, 1);
  const logged = events(agent, "spec_unreadable");
  assert.equal(logged.length, 1, "said once, not on every tick");
  assert.equal(logged[0]?.key, "long");
  assert.match(String(logged[0]?.reason), /^INVALID_SPEC: title: /);
  assert.equal(agent.ctx.state.data.intents?.["draft:long"], undefined, "no bytes are frozen");
  length = 200;
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["good", "long"]);
});

test("a draft with a text missing is refused, and does not stop the next one", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const bad = { key: "bad", spec: { ...BASE, class: "B" }, closeInSeconds: 60, maxPairs: 2 };
  Object.assign(agent.ctx as object, { model: { questions: async () => [bad, titledQuestion("good", 200)] } });
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["good"]);
  assert.equal(events(agent, "spec_unreadable").length, 1);
});

test("a suggestion whose write-up the schema refuses is neither claimed nor created", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const claims: string[] = [];
  withClient(agent, {
    listSuggestions: async () => ({ items: [{ id: SUGGESTION, text: "Will it happen?" }] }),
    getSuggestion: async () => ({ text: "Will it happen?" }),
    claimSuggestion: async (id: string) => void claims.push(id),
  });
  Object.assign(agent.ctx as object, { model: { questions: async () => [], fromSuggestion: async () => titledQuestion("long", 201) } });
  await creator(agent.ctx);
  assert.deepEqual(claims, []);
  agent.ctx.state.data.acted["creator.claimed"] = [SUGGESTION];
  await creator(agent.ctx);
  assert.deepEqual(createsOf(agent), []);
  assert.equal(agent.ctx.state.data.intents?.[`suggestion:${SUGGESTION}`], undefined);
});

test("a saved intent the schema refuses that was never sent is reported once and does not stop the next one", async () => {
  const chain = new FakeLogChain();
  startNonce(chain);
  const agent = await creatorWithRoom(chain, quietCreate());
  const { spec } = titledQuestion("old", 201);
  const text = JSON.stringify(spec);
  agent.ctx.state.data.intents = {
    "draft:old": { key: "old", specHash: keccak256(new TextEncoder().encode(text)), spec: text, closeInSeconds: 60, maxPairs: 2 },
  };
  Object.assign(agent.ctx as object, { model: { questions: async () => [titledQuestion("good", 200)] } });
  await creator(agent.ctx);
  await creator(agent.ctx);
  assert.deepEqual(agent.ctx.state.data.acted["creator.drafts"], ["good"]);
  assert.equal(createsOf(agent).length, 1);
  assert.equal(events(agent, "spec_unreadable").length, 1);
});
