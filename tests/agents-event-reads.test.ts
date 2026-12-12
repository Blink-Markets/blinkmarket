import assert from "node:assert/strict";
import { after, test } from "node:test";
import { keccak256, type Hex } from "viem";
import { creator } from "../examples/agents/src/roles/creator.ts";
import { juror } from "../examples/agents/src/roles/juror.ts";
import { maker } from "../examples/agents/src/roles/maker.ts";
import { proposer } from "../examples/agents/src/roles/proposer.ts";
import { loadState } from "../examples/agents/src/lib/state.ts";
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

const DRAFT = { key: "q1", spec: { class: "B", title: "Will it rain?" }, closeInSeconds: 60, maxPairs: 2 };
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
function makerAgent(chain: FakeLogChain, origin: number) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin,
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
function proposerAgent(chain: FakeLogChain, origin: number) {
  return fakeAgent(chain, {
    range: RANGE,
    chunks: CHUNKS,
    origin,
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
function jurorAgent(chain: FakeLogChain, origin: number, dispute: DisputeView) {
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
    withClient(agent, { listMarkets: async () => ({ items: [], next: null }) });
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
  const agent = await jurorAgent(chain, LONG_HEAD - 50, { settled: true, currentRound: 1n });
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
