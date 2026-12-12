import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentAbi } from "../packages/client/src/index.ts";
import {
  DEFAULT_LOG_BLOCK_RANGE,
  DEFAULT_LOG_CHUNKS_PER_TICK,
  blockAtOrAfter,
  initChainState,
  scanEvents,
  withScanBudget,
  type ScanSpec,
} from "../examples/agents/src/lib/events.ts";
import { emptyState, loadState, saveState, type AgentState } from "../examples/agents/src/lib/state.ts";
import {
  FakeLogChain,
  LONG_HEAD,
  MARKETS,
  ME,
  OTHER,
  START_BLOCK,
  cleanFakeDirs,
  fakeAgent,
  rangeError,
  timestampOf,
} from "./helpers/fake-log-chain.ts";

after(cleanFakeDirs);

const RANGE = 200;
const deposits = (key = "t.deposits"): ScanSpec => ({
  key,
  address: MARKETS,
  abi: agentAbi.markets,
  eventName: "MakerDeposited",
  args: { maker: ME },
  fact: (args) => String(args.amount),
});

test("the defaults work against a node that refuses more than 200 blocks", () => {
  assert.ok(DEFAULT_LOG_BLOCK_RANGE <= 200);
  assert.ok(DEFAULT_LOG_CHUNKS_PER_TICK >= 1);
});

test("a scan reads forward from its origin in chunks of at most the range, and finds the facts of every chunk", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 1_000;
  for (const [i, offset] of [3, 250, 399, 400, 980].entries())
    chain.add(origin + offset, MARKETS, "MakerDeposited", { maker: ME, amount: BigInt(i + 1) });
  chain.add(origin + 500, MARKETS, "MakerDeposited", { maker: OTHER, amount: 99n });
  // A deposit just before the origin belongs to no run of this state.
  chain.add(origin - 1, MARKETS, "MakerDeposited", { maker: ME, amount: 77n });
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 100, origin });
  const result = await scanEvents(agent.ctx, deposits());
  assert.equal(result.complete, true);
  assert.deepEqual([...result.found].sort(), ["1", "2", "3", "4", "5"]);
  assert.equal(chain.lowest(), origin, "nothing below the state's creation block is read");
  assert.ok(chain.widest() <= RANGE);
  assert.equal(chain.reads.length, 6, "1,001 blocks in chunks of 200");
  assert.equal(chain.reads.at(-1)!.toBlock, LONG_HEAD, "the last chunk ends at the head");
});

test("the filter the caller gives is passed to the node, and the range is set from both sides", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin: LONG_HEAD - 10 });
  await scanEvents(agent.ctx, deposits());
  assert.deepEqual(chain.reads.map((r) => [r.eventName, r.args, r.fromBlock, r.toBlock]), [["MakerDeposited", { maker: ME }, LONG_HEAD - 10, LONG_HEAD]]);
});

test("one tick reads at most the configured number of chunks, and the next call goes on from the cursor", async () => {
  const chain = new FakeLogChain();
  const origin = START_BLOCK;
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 4, origin });
  const first = await scanEvents(agent.ctx, deposits());
  assert.equal(first.complete, false);
  assert.equal(chain.reads.length, 4);
  const second = await scanEvents(agent.ctx, deposits());
  assert.equal(second.complete, false);
  assert.equal(chain.reads[4]!.fromBlock, origin + 4 * RANGE, "the second call continues where the first stopped");
  assert.equal(chain.reads.length, 8);
  // Every read is bounded, however far behind the scan is.
  assert.ok(chain.widest() <= RANGE);
});

test("the bound of a role tick is shared by all of its scans, and each tick gets a new one", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin: START_BLOCK });
  await withScanBudget(agent.ctx, async () => {
    await scanEvents(agent.ctx, deposits("a"));
    await scanEvents(agent.ctx, deposits("b"));
    await scanEvents(agent.ctx, deposits("c"));
  });
  assert.equal(chain.reads.length, 5, "three scans, one budget");
  await withScanBudget(agent.ctx, async () => {
    await scanEvents(agent.ctx, deposits("b"));
  });
  assert.equal(chain.reads.length, 10, "the next tick starts with a full budget");
  // Outside a tick a call has a budget of its own.
  await scanEvents(agent.ctx, deposits("c"));
  assert.equal(chain.reads.length, 15);
});

test("the cursor and the facts survive a restart, and the second run reads only new blocks", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 700;
  chain.add(origin + 10, MARKETS, "MakerDeposited", { maker: ME, amount: 1n });
  const first = await fakeAgent(chain, { range: RANGE, chunks: 100, origin });
  assert.equal((await scanEvents(first.ctx, deposits())).complete, true);
  const saved = await loadState(first.dir);
  assert.equal(saved.chain!.scans["t.deposits"]!.next, LONG_HEAD + 1);
  assert.deepEqual(saved.chain!.scans["t.deposits"]!.found, ["1"]);

  // New blocks arrive, one of them with a deposit; the process has been restarted.
  chain.head += 50;
  chain.add(chain.head - 5, MARKETS, "MakerDeposited", { maker: ME, amount: 2n });
  const reads = chain.reads.length;
  const second = await first.restart();
  const result = await scanEvents(second.ctx, deposits());
  assert.deepEqual([...result.found].sort(), ["1", "2"], "what was found earlier is not lost");
  assert.equal(chain.reads.length, reads + 1);
  assert.equal(chain.reads[reads]!.fromBlock, LONG_HEAD + 1);
  assert.equal(chain.reads[reads]!.toBlock, LONG_HEAD + 50);
  // At the same head a further call asks the node for nothing.
  await scanEvents(second.ctx, deposits());
  assert.equal(chain.reads.length, reads + 1);
});

test("a cursor that has moved by less than a chunk and found nothing is not written to the disk on every call", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin: LONG_HEAD - 10 });
  let saves = 0;
  const realSave = agent.ctx.state.save;
  agent.ctx.state.save = async () => {
    saves++;
    return realSave();
  };
  await scanEvents(agent.ctx, deposits());
  for (let i = 0; i < 5; i++) {
    chain.head += 3;
    await scanEvents(agent.ctx, deposits());
  }
  assert.ok(saves <= 1, `saved ${saves} times`);
  // A fact is always saved at once.
  chain.head += 1;
  chain.add(chain.head, MARKETS, "MakerDeposited", { maker: ME, amount: 5n });
  const before = saves;
  await scanEvents(agent.ctx, deposits());
  assert.equal(saves, before + 1);
});

test("a failed save of a cursor does not stop the scan: it is read again after a restart, and the failure is logged", async () => {
  const chain = new FakeLogChain();
  const origin = LONG_HEAD - 20;
  chain.add(origin + 5, MARKETS, "MakerDeposited", { maker: ME, amount: 1n });
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin });
  agent.ctx.state.save = async () => {
    throw new Error("SAVE_INTERRUPTED");
  };
  const result = await scanEvents(agent.ctx, deposits());
  assert.deepEqual([...result.found], ["1"]);
  assert.equal(agent.lines.filter((l) => l.event === "scan_save_failed").length, 1);
});

test("a scan with no cursor starts where its own start function says; a scan with one ignores it", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin: LONG_HEAD - 1_000 });
  let asked = 0;
  const spec: ScanSpec = { ...deposits("late"), startAt: async () => (asked++, LONG_HEAD - 30) };
  await scanEvents(agent.ctx, spec);
  assert.equal(chain.reads[0]!.fromBlock, LONG_HEAD - 30);
  chain.head += 10;
  await scanEvents(agent.ctx, spec);
  assert.equal(asked, 1);
});

test("a node's refusal of the range is a code, leaves the cursor where it was, and names the range to lower", async () => {
  const chain = new FakeLogChain({ maxRange: 50 });
  const origin = LONG_HEAD - 1_000;
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin });
  await assert.rejects(
    () => scanEvents(agent.ctx, deposits()),
    (error: Error) => error.message === "LOG_RANGE_REFUSED" && !error.message.includes("limited"),
  );
  assert.equal(agent.ctx.state.data.chain!.scans["t.deposits"]!.next, origin, "nothing was skipped");
  const refused = agent.lines.find((l) => l.event === "log_range_refused");
  assert.deepEqual(refused && [refused.scan, refused.range], ["t.deposits", RANGE]);
  // Other providers word it differently.
  for (const text of ["query exceeds max block range 2000", "block range too large", "Log response size exceeded", "query returned more than 10000 results"]) {
    chain.failNext = new Error(text);
    await assert.rejects(() => scanEvents(agent.ctx, deposits()), /^Error: LOG_RANGE_REFUSED$/, text);
  }
  // Any other failure goes on as it is: the loop reports its own code.
  chain.failNext = new Error("socket hang up");
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), /socket hang up/);
  chain.failNext = rangeError(50);
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), /LOG_RANGE_REFUSED/);
});

test("a rate limit or a quota is not a range refusal, even when the node gives it the code of one", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 5, origin: LONG_HEAD - 100 });
  for (const text of ["rate limit exceeded", "daily request count exceeded", "Too many requests"]) {
    chain.failNext = Object.assign(new Error(`RPC Request failed.\n\nDetails: ${text}`), { name: "RpcRequestError", code: -32005 });
    await assert.rejects(
      () => scanEvents(agent.ctx, deposits()),
      (error: Error) => error.message.includes(text) && !error.message.includes("LOG_RANGE_REFUSED"),
      text,
    );
  }
  assert.equal(agent.lines.filter((l) => l.event === "log_range_refused").length, 0);
  // The same code with a message about the size of the answer is a range refusal, and -32614 is one by its code alone.
  chain.failNext = Object.assign(new Error("query returned more than 10000 results"), { code: -32005 });
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), new Error("LOG_RANGE_REFUSED"));
  chain.failNext = Object.assign(new Error("no words about it"), { code: -32614 });
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), new Error("LOG_RANGE_REFUSED"));
  // A rate limit that sits as the cause of the error viem raises is passed on too.
  chain.failNext = Object.assign(new Error("RPC Request failed."), { cause: Object.assign(new Error("daily request count exceeded"), { code: -32005 }) });
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), /RPC Request failed/);
});

test("with a node that refuses more than 10 blocks (a provider's free tier) and a range of 10, a tick every 10 seconds keeps up with 2-second blocks and catches up over several ticks", async () => {
  const chain = new FakeLogChain({ maxRange: 10 });
  const origin = LONG_HEAD - 4_000;
  chain.add(origin + 1_234, MARKETS, "MakerDeposited", { maker: ME, amount: 1n });
  const agent = await fakeAgent(chain, { range: 10, origin });
  // A lag of 4,000 blocks, with the default budget of a tick: caught up within a modest number of ticks.
  const keys = ["t.deposits", "t.b", "t.c"];
  let ticks = 0;
  for (; ticks < 150; ticks++) {
    chain.head += 5;
    const results = await withScanBudget(agent.ctx, async () => {
      const all = [];
      for (const key of keys) all.push(await scanEvents(agent.ctx, deposits(key)));
      return all;
    });
    if (results.every((r) => r.complete)) break;
  }
  assert.ok(ticks < 150, `caught up after ${ticks} ticks`);
  assert.ok(chain.widest() <= 10, "no read is wider than the provider allows");
  assert.deepEqual(agent.ctx.state.data.chain!.scans["t.deposits"]!.found, ["1"]);
  // Steady state: 5 new blocks a tick take one chunk of one scan, and several scans share a tick's budget.
  for (let i = 0; i < 5; i++) {
    chain.head += 5;
    const reads = chain.reads.length;
    await withScanBudget(agent.ctx, async () => {
      for (const key of keys) await scanEvents(agent.ctx, deposits(key));
    });
    assert.ok(chain.reads.length - reads <= keys.length, "one chunk per scan");
  }
  const after = await withScanBudget(agent.ctx, () => scanEvents(agent.ctx, deposits()));
  assert.equal(after.complete, true);
});

test("a provider's wording of the 10-block refusal is a LOG_RANGE_REFUSED code, and a range of 10 does not trigger it", async () => {
  const chain = new FakeLogChain({ maxRange: 10 });
  const agent = await fakeAgent(chain, { range: 200, origin: LONG_HEAD - 100 });
  chain.failNext = new Error(
    "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x1, 0x2]",
  );
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), new Error("LOG_RANGE_REFUSED"));
  // The refusal of the fake itself (range 200 against a limit of 10) is the same code.
  await assert.rejects(() => scanEvents(agent.ctx, deposits()), new Error("LOG_RANGE_REFUSED"));
  const ten = await fakeAgent(chain, { range: 10, chunks: 100, origin: LONG_HEAD - 100 });
  assert.equal((await scanEvents(ten.ctx, deposits())).complete, true);
});

test("a scan says once that it is behind, and once that it has caught up", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain, { range: RANGE, chunks: 2, origin: LONG_HEAD - 1_000 });
  for (let i = 0; i < 6; i++) await scanEvents(agent.ctx, deposits());
  assert.equal(agent.lines.filter((l) => l.event === "chain_scan_behind").length, 1);
  assert.equal(agent.lines.filter((l) => l.event === "chain_scan_caught_up").length, 1);
  assert.ok(agent.lines.filter((l) => l.event === "chain_scan_behind")[0]!.scan === "t.deposits");
});

test("blockAtOrAfter finds the first block that is not older than a time, with a few block reads", async () => {
  const chain = new FakeLogChain();
  const agent = await fakeAgent(chain);
  const target = START_BLOCK + 1_234_567;
  assert.equal(await blockAtOrAfter(agent.ctx, timestampOf(target)), target);
  assert.equal(await blockAtOrAfter(agent.ctx, timestampOf(target) - 1), target, "a time between two blocks gives the later one");
  assert.ok(chain.callsOf("getBlock") <= 2 * 23, "about log2 of the chain's length per search");
  assert.equal(await blockAtOrAfter(agent.ctx, 0), START_BLOCK, "a time before the deployment gives its first block");
  assert.equal(await blockAtOrAfter(agent.ctx, timestampOf(LONG_HEAD + 1_000)), LONG_HEAD, "a time after the head gives the head");
});

// ---- the state's creation block ----

const initOptions = (chain: FakeLogChain, data: AgentState, extra: Partial<Parameters<typeof initChainState>[0]> = {}) => ({
  data,
  existed: false,
  publicClient: chain as never,
  address: ME,
  startBlock: START_BLOCK,
  save: async () => undefined,
  ...extra,
});

test("a new state records the head as its origin and saves it at once", async () => {
  const chain = new FakeLogChain();
  const data = emptyState();
  let saved = 0;
  await initChainState(initOptions(chain, data, { save: async () => void saved++ }));
  assert.deepEqual(data.chain, { origin: LONG_HEAD, scans: {} });
  assert.equal(saved, 1);
});

test("a new state refuses a wallet that has already sent transactions, unless the operator names a block", async () => {
  const chain = new FakeLogChain();
  chain.nonce = 3;
  await assert.rejects(initChainState(initOptions(chain, emptyState())), new Error("STATE_NEW_WALLET_USED"));
  const data = emptyState();
  await initChainState(initOptions(chain, data, { fromBlock: START_BLOCK }));
  assert.equal(data.chain!.origin, START_BLOCK);
  // A block above the head is a mistake, not a start.
  await assert.rejects(initChainState(initOptions(chain, emptyState(), { fromBlock: LONG_HEAD + 1 })), new Error("LOG_FROM_BLOCK_AHEAD"));
});

test("a state file from before this change has no origin and starts at the deployment, whatever the wallet did", async () => {
  const chain = new FakeLogChain();
  chain.nonce = 40;
  const data = emptyState();
  await initChainState(initOptions(chain, data, { existed: true }));
  assert.equal(data.chain!.origin, START_BLOCK);
  const named = emptyState();
  await initChainState(initOptions(chain, named, { existed: true, fromBlock: START_BLOCK + 5 }));
  assert.equal(named.chain!.origin, START_BLOCK + 5);
});

test("a state that has an origin keeps it, and the chain is not asked", async () => {
  const chain = new FakeLogChain();
  const data: AgentState = { ...emptyState(), chain: { origin: 123, scans: {} } };
  await initChainState(initOptions(chain, data, { existed: true, fromBlock: 999 }));
  assert.equal(data.chain!.origin, 123);
  assert.deepEqual(chain.calls, []);
});

// ---- the state file ----

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

test("the state file keeps a valid chain record and refuses a damaged one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blink-scan-state-"));
  dirs.push(dir);
  const good: AgentState = { ...emptyState(), chain: { origin: 5, scans: { a: { next: 9, found: ["x", "y"] } } } };
  await saveState(dir, good);
  assert.deepEqual(await loadState(dir), good);
  for (const chain of [
    [],
    { origin: -1, scans: {} },
    { origin: 1.5, scans: {} },
    { origin: 1 },
    { origin: 1, scans: [] },
    { origin: 1, scans: { a: { next: "9", found: [] } } },
    { origin: 1, scans: { a: { next: 9, found: [1] } } },
    { origin: 1, scans: { a: { next: 9 } } },
  ]) {
    await writeFile(join(dir, "state.json"), JSON.stringify({ salts: {}, acted: {}, fills: {}, chain }));
    await assert.rejects(loadState(dir), new Error("STATE_CORRUPT"), JSON.stringify(chain));
  }
});
