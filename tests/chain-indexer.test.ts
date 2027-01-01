import { presets } from "../packages/schemas/src/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chainIndexHealth,
  createChainIndexer,
  rebuildChainProjection,
  startChainIndexer,
} from "../packages/application/src/chain-indexer.ts";
import { postgresProtocolIndexStore } from "../packages/adapters/src/protocol-index-store.ts";
import { foldProtocolEvents } from "../packages/domain/src/protocol-reducer.ts";
import {
  FakeChain,
  MAKER,
  TAKER,
  MARKET_ADDRESS,
  makerDeposited,
  marketCreated,
  quoteFilled,
  quoteCancelled,
  type FakeReaderOptions,
} from "./helpers/fake-chain.ts";
import { createTestDatabase } from "./helpers/database.ts";
import { seedProtocolDeployment } from "./helpers/protocol-index.ts";
import { UNIT_6 } from "./helpers/units.ts";
export async function setup(
  options: {
    reader?: FakeReaderOptions;
    rangeSize?: number;
    leaseMs?: number;
    empty?: boolean;
  } = {},
) {
  const t = await createTestDatabase();
  await seedProtocolDeployment(t.pool, "d1");
  await t.setRole("blink_indexer");
  const chain = new FakeChain(9n);
  if (!options.empty) {
    chain.mine([
      marketCreated(1),
      { name: "MarketOpened", args: { marketId: "1", openAt: "1020", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000" } },
      makerDeposited(100000000n),
    ]);
    chain.mine([quoteFilled(1)]);
  }
  chain.mineTo(14n);
  const store = postgresProtocolIndexStore(t.pool),
    readerOptions: FakeReaderOptions = { ...options.reader };
  const indexerFor = (workerId = "w1") =>
    createChainIndexer({
      store,
      reader: chain.reader(readerOptions),
      deploymentId: "d1",
      marketAddress: MARKET_ADDRESS,
      deploymentBlock: 10n,
      workerId,
      rangeSize: options.rangeSize ?? 500,
      leaseMs: options.leaseMs ?? 30000,
    });
  const indexer = indexerFor();
  return {
    t,
    chain,
    store,
    indexer,
    indexerFor,
    readerOptions,
    close: t.close,
    cursor: () => store.loadCursor("d1"),
  };
}
test("initial sync and overlapping duplicate logs count once", async () => {
  const s = await setup({
    reader: { duplicateLogs: true, overlappingLogs: true },
  });
  try {
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    assert.deepEqual(
      await s.store.loadProjection("d1"),
      foldProtocolEvents(s.chain.allEvents(), presets.alpha, UNIT_6),
    );
    s.chain.mine();
    await s.indexer.syncOnce();
    assert.equal(
      (await s.store.loadProjection("d1")).makers.get(MAKER)?.freeMicros,
      "96000000",
    );
    assert.equal((await s.store.loadCanonicalEvents("d1")).length, 4);
  } finally {
    await s.close();
  }
});
test("range size bounds progress and empty ranges advance", async () => {
  const s = await setup({ rangeSize: 2 });
  try {
    assert.equal((await s.indexer.syncOnce()).advancedTo, 11n);
    assert.equal((await s.indexer.syncOnce()).advancedTo, 13n);
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    assert.equal((await s.indexer.health()).ready, true);
  } finally {
    await s.close();
  }
});
test("a range the provider refuses is read in smaller parts, and the size comes back", async () => {
  const sizes: number[] = [];
  const s = await setup({
    empty: true,
    rangeSize: 64,
    reader: { maxLogs: 3, onLogs: (from, to) => sizes.push(Number(to - from) + 1) },
  });
  try {
    // Eight busy blocks, each at the limit, and a long quiet stretch after them.
    for (let n = 0; n < 8; n++) s.chain.mine([1, 2, 3].map(() => makerDeposited(1n)));
    s.chain.mineTo(400n);
    let failures = 0;
    for (let i = 0; i < 60 && (await s.cursor())?.blockNumber !== 400n; i++)
      await s.indexer.syncOnce().catch(() => failures++);
    assert.equal((await s.cursor())?.blockNumber, 400n);
    assert.equal((await s.store.loadCanonicalEvents("d1")).length, 24);
    assert.ok(failures > 0 && failures < 30, `${failures} refusals`);
    assert.equal(Math.min(...sizes), 1);
    assert.equal(Math.max(...sizes), 64);
    assert.ok(sizes.lastIndexOf(64) > sizes.lastIndexOf(1), "the full size is used again after the busy part");
  } finally {
    await s.close();
  }
});
test("a failure before a range is read, and an abort, leave the size alone", async () => {
  const sizes: number[] = [];
  const s = await setup({ empty: true, rangeSize: 8, reader: { onLogs: (from, to) => sizes.push(Number(to - from) + 1) } });
  try {
    s.chain.mineTo(40n);
    s.readerOptions.chainId = 1;
    for (let i = 0; i < 3; i++) await assert.rejects(s.indexer.syncOnce(), /CHAIN_ID_MISMATCH/);
    s.readerOptions.chainId = 84532;
    await s.indexer.syncOnce();
    assert.deepEqual(sizes, [8]);
    // The provider fails before the next range is read, and a call is aborted while it reads one.
    s.readerOptions.headOverride = 999n;
    await assert.rejects(s.indexer.syncOnce());
    delete s.readerOptions.headOverride;
    const stop = new AbortController();
    s.readerOptions.afterLogs = () => stop.abort();
    await assert.rejects(s.indexer.syncOnce(stop.signal));
    delete s.readerOptions.afterLogs;
    assert.equal((await s.indexer.syncOnce()).advancedTo, 25n);
    assert.deepEqual(sizes, [8, 8, 8]);
    // The last block before the head cannot be made smaller: it is tried again until the provider answers.
    s.chain.mine([makerDeposited(1n)]);
    s.readerOptions.maxLogs = 0;
    for (let i = 0; i < 30 && (await s.cursor())!.blockNumber < 40n; i++) await s.indexer.syncOnce().catch(() => undefined);
    assert.equal((await s.cursor())!.blockNumber, 40n);
    for (let i = 0; i < 3; i++) await assert.rejects(s.indexer.syncOnce(), /too many results/);
    assert.equal(sizes.at(-1), 1);
    delete s.readerOptions.maxLogs;
    assert.equal((await s.indexer.syncOnce()).advancedTo, 41n);
  } finally {
    await s.close();
  }
});
test("a provider that answers contract reads for recent blocks only is asked for the full range again", async () => {
  let to = 0n;
  const s = await setup({ empty: true });
  try {
    s.chain.mineAt(15n, [makerDeposited(1n)]);
    s.chain.mineTo(400n);
    s.readerOptions.onLogs = (_, end) => { to = end; };
    s.readerOptions.agrees = () => {
      if (s.chain.head - to > 128n) throw new Error("missing trie node");
      return true;
    };
    s.readerOptions.maxLogs = 0;
    await assert.rejects(s.indexer.syncOnce(), /too many results/);
    delete s.readerOptions.maxLogs;
    for (let i = 0; i < 20 && (await s.cursor())!.blockNumber < 400n; i++) await s.indexer.syncOnce().catch(() => undefined);
    assert.equal((await s.cursor())!.blockNumber, 400n);
  } finally {
    await s.close();
  }
});
test("the projection is copied once for a range, however many events it has", async (t) => {
  const copies = async (events: number) => {
    const s = await setup({ empty: true });
    const clone = t.mock.method(globalThis, "structuredClone");
    try {
      s.chain.mine(Array.from({ length: events }, () => makerDeposited(1n)));
      assert.equal((await s.indexer.syncOnce()).advancedTo, 15n);
      return clone.mock.callCount();
    } finally {
      clone.mock.restore();
      await s.close();
    }
  };
  assert.equal(await copies(200), await copies(1));
});
test("lease contention, token fencing and version fencing", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    assert.equal(await s.store.claimLease("d1", "w2", 10000), null);
    assert.equal((await s.indexerFor("w2").syncOnce()).advancedTo, null);
    const old = (await s.store.claimLease("d1", "w1", 10000))!,
      fresh = (await s.store.claimLease("d1", "w1", 10000))!,
      cursor = (await s.cursor())!;
    await assert.rejects(
      s.store.setGate(old, cursor.version, null),
      /CHAIN_LEASE_LOST/,
    );
    await s.store.setGate(fresh, cursor.version, null);
    await assert.rejects(
      s.store.setGate(fresh, cursor.version, null),
      /CHAIN_VERSION_CONFLICT/,
    );
    await s.store.releaseLease(old);
    assert.equal(await s.store.claimLease("d1", "w2", 10000), null);
    await s.store.releaseLease(fresh);
    assert.ok(await s.store.claimLease("d1", "w2", 10000));
  } finally {
    await s.close();
  }
});
test("a provider behind our cursor cannot cause a rollback", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    const before = await s.cursor();
    s.readerOptions.headOverride = 10n;
    await s.indexer.syncOnce();
    assert.deepEqual(await s.cursor(), before);
  } finally {
    await s.close();
  }
});
test("a head from one node and no block at the cursor from another, which is behind, cannot cause a rollback", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    const before = await s.cursor();
    const ahead = s.chain.snapshot();
    const reader = s.chain.reader();
    const head = await reader.head();
    s.chain.rewind(13n);
    const indexer = createChainIndexer({
      store: s.store,
      reader: { ...reader, head: async () => head },
      deploymentId: "d1",
      marketAddress: MARKET_ADDRESS,
      deploymentBlock: 10n,
      workerId: "w1",
    });
    assert.deepEqual(await indexer.syncOnce(), { advancedTo: null, reorgedTo: null, gateReason: null });
    assert.deepEqual(await s.cursor(), before);
    s.chain.restore(ahead);
    s.chain.mine();
    assert.equal((await s.indexer.syncOnce()).advancedTo, 15n);
  } finally {
    await s.close();
  }
});
test("reorg tombstones events and restores all projection families", async () => {
  const s = await setup();
  try {
    s.chain.mine([
      {
        contract: "REGISTRY",
        name: "Registered",
        args: { account: MAKER, feePaid: "1" },
      },
      {
        contract: "REGISTRY",
        name: "RoleJoined",
        args: { account: MAKER, role: "1", amount: "100000000" },
      },
      {
        contract: "REGISTRY",
        name: "CreditGained",
        args: { account: MAKER, role: "1", amount: "8", credit: "8" },
      },
      { contract: "JURORS", name: "Staked", args: { juror: MAKER, amount: "1000" } },
    ]);
    await s.indexer.syncOnce();
    const before = await s.store.loadProjection("d1");
    s.chain.mine([
      {
        contract: "REGISTRY",
        name: "Registered",
        args: { account: TAKER, feePaid: "1" },
      },
      {
        contract: "REGISTRY",
        name: "RoleJoined",
        args: { account: TAKER, role: "2", amount: "100000000" },
      },
      {
        contract: "REGISTRY",
        name: "CreditGained",
        args: { account: TAKER, role: "2", amount: "5", credit: "5" },
      },
      {
        name: "TemplateRegistered",
        args: {
          templateId: "0x" + "9".repeat(64),
          cls: "0",
          parserHash: "0x" + "8".repeat(64),
          uri: "ipfs://t",
        },
      },
      marketCreated(2),
      quoteFilled(2),
      { contract: "JURORS", name: "Staked", args: { juror: TAKER, amount: "500" } },
      {
        contract: "RESOLUTION",
        name: "Proposed",
        args: {
          id: "1",
          proposer: TAKER,
          outcome: "0",
          bond: "5",
          challengeEnd: "1100",
          evidenceHash: "0x" + "6".repeat(64),
          evidenceURI: "ipfs://e",
        },
      },
      { name: "MarketProposed", args: { marketId: "1" } },
      {
        contract: "RESOLUTION",
        name: "DisputeOpened",
        args: {
          disputeId: "1",
          marketId: "1",
          challenger: MAKER,
          kind: "1",
          bond: "5",
          ground: "0",
          evidenceHash: "0x" + "5".repeat(64),
          claim: "1",
        },
      },
      {
        contract: "RESOLUTION",
        name: "VoteCommitted",
        args: { disputeId: "1", round: "0", juror: TAKER, weight: "500" },
      },
      { name: "MarketFinalized", args: { marketId: "1", outcome: "0" } },
      {
        name: "FeesDistributed",
        args: { marketId: "1", amount: "0", keeper: TAKER, keeperTip: "0" },
      },
      {
        name: "PositionRedeemed",
        args: {
          marketId: "1",
          account: TAKER,
          yes: "20",
          no: "0",
          payout: "20000000",
        },
      },
      {
        name: "PositionRedeemed",
        args: {
          marketId: "1",
          account: MAKER,
          yes: "0",
          no: "20",
          payout: "0",
        },
      },
      quoteCancelled(3),
      { name: "MakerEpochIncremented", args: { maker: MAKER, epoch: "1" } },
      {
        contract: "ANCHOR",
        name: "Anchored",
        args: { root: "0x" + "7".repeat(64), by: TAKER, at: "1030" },
      },
      {
        contract: "GOVERNOR",
        name: "SuccessorAdopted",
        args: { registry: TAKER, effectiveAt: "2000" },
      },
    ]);
    await s.indexer.syncOnce();
    const grown = await s.store.loadProjection("d1");
    assert.deepEqual(
      [grown.proposals.size, grown.disputes.size, grown.rounds.size, grown.votes.size, grown.jurors.size, grown.fees.size],
      [1, 1, 1, 1, 2, 1],
    );
    s.chain.rewind(15n);
    s.chain.mine();
    const reorg = await s.indexer.syncOnce();
    assert.equal(reorg.reorgedTo, 15n);
    assert.equal((await s.cursor())?.gateReason, "REORG_IN_PROGRESS");
    assert.deepEqual(await s.store.loadProjection("d1"), before);
    assert.equal(
      (
        await s.t.pool.query(
          "SELECT count(*)::int AS n FROM protocol.events WHERE NOT canonical",
        )
      ).rows[0].n,
      19, // the 15 older events plus the four resolution and juror events
    );
    await s.indexer.syncOnce();
    assert.equal((await s.cursor())?.gateReason, null);
    const counts = await s.t.pool.query(
      "SELECT (SELECT count(*)::int FROM protocol.account_roles) AS roles,(SELECT count(*)::int FROM protocol.credit) AS credit",
    );
    assert.deepEqual(counts.rows[0], { roles: 7, credit: 7 });
    // The newer resolution, juror and fee rows are gone; the older juror row stays.
    const resolution = await s.t.pool.query(
      `SELECT (SELECT count(*)::int FROM protocol.proposals) AS proposals,(SELECT count(*)::int FROM protocol.disputes) AS disputes,
        (SELECT count(*)::int FROM protocol.rounds) AS rounds,(SELECT count(*)::int FROM protocol.votes) AS votes,
        (SELECT count(*)::int FROM protocol.jurors) AS jurors,(SELECT count(*)::int FROM protocol.fees) AS fees`,
    );
    assert.deepEqual(resolution.rows[0], { proposals: 0, disputes: 0, rounds: 0, votes: 0, jurors: 1, fees: 0 });
  } finally {
    await s.close();
  }
});
test("a previously orphaned branch revives its event rows", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    const branch = s.chain.snapshot();
    s.chain.rewind(10n);
    s.chain.mineTo(14n);
    await s.indexer.syncOnce();
    await s.indexer.syncOnce();
    s.chain.restore(branch);
    await s.indexer.syncOnce();
    await s.indexer.syncOnce();
    assert.deepEqual(
      await s.store.loadProjection("d1"),
      foldProtocolEvents(s.chain.allEvents(), presets.alpha, UNIT_6),
    );
    assert.equal(
      (
        await s.t.pool.query(
          "SELECT count(*)::int AS n FROM protocol.events WHERE canonical",
        )
      ).rows[0].n,
      4,
    );
  } finally {
    await s.close();
  }
});
test("finalized conflicts stay gated", async () => {
  const s = await setup({ reader: { finalized: 12n } });
  try {
    await s.indexer.syncOnce();
    s.chain.rewind(10n);
    s.chain.mineTo(14n);
    assert.equal((await s.indexer.syncOnce()).gateReason, "FINALIZED_CONFLICT");
    assert.equal((await s.indexer.syncOnce()).gateReason, "FINALIZED_CONFLICT");
  } finally {
    await s.close();
  }
});
test("a shallow reorg recovers to the stored finalized boundary", async () => {
  const s = await setup({ reader: { finalized: 12n }, empty: true });
  try {
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    s.chain.rewind(13n);
    s.chain.mine();
    assert.equal((await s.indexer.syncOnce()).reorgedTo, 12n);
    assert.equal((await s.cursor())?.gateReason, "REORG_IN_PROGRESS");
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    assert.equal((await s.cursor())?.gateReason, null);
    assert.equal((await s.cursor())?.blockHash, s.chain.at(14n)?.hash);
  } finally {
    await s.close();
  }
});
test("a sparse reorg can recover below finality when no boundary header was stored", async () => {
  const s = await setup({ reader: { finalized: null }, empty: true });
  try {
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    assert.equal(
      (
        await s.t.pool.query(
          "SELECT count(*)::int AS n FROM chain.blocks WHERE deployment_id='d1' AND canonical AND number=12",
        )
      ).rows[0].n,
      0,
    );
    s.readerOptions.finalized = 12n;
    s.chain.rewind(13n);
    s.chain.mine();
    assert.equal((await s.indexer.syncOnce()).reorgedTo, 9n);
    assert.equal((await s.cursor())?.gateReason, "REORG_IN_PROGRESS");
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    assert.equal((await s.cursor())?.gateReason, null);
    assert.equal((await s.cursor())?.blockHash, s.chain.at(14n)?.hash);
  } finally {
    await s.close();
  }
});
test("a mismatching stored header at finality still gates", async () => {
  const s = await setup({ reader: { finalized: 12n } });
  try {
    s.chain.rewind(11n);
    s.chain.mineAt(12n, [makerDeposited(1n)]);
    s.chain.mineTo(14n);
    await s.indexer.syncOnce();
    s.chain.rewind(11n);
    s.chain.mineTo(14n);
    assert.equal((await s.indexer.syncOnce()).gateReason, "FINALIZED_CONFLICT");
  } finally {
    await s.close();
  }
});
test("a change below the finality that later syncs stored is a conflict, also when the provider stops giving finality", async () => {
  for (const given of [18n, null]) {
    const s = await setup({ reader: { finalized: 12n }, empty: true });
    try {
      await s.indexer.syncOnce();
      s.chain.mineTo(20n);
      s.readerOptions.finalized = 18n;
      assert.equal((await s.indexer.syncOnce()).advancedTo, 20n);
      s.readerOptions.finalized = given;
      // An idle poll in between forgets nothing.
      await s.indexer.syncOnce();
      assert.equal((await s.cursor())?.finalizedNumber, 18n);
      s.chain.rewind(16n);
      s.chain.mineTo(22n);
      assert.equal((await s.indexer.syncOnce()).gateReason, "FINALIZED_CONFLICT");
    } finally {
      await s.close();
    }
  }
});
test("a rollback stores the finality it saw, and a later change below it is a conflict", async () => {
  const s = await setup({ reader: { finalized: 12n }, empty: true });
  try {
    await s.indexer.syncOnce();
    s.chain.rewind(13n);
    s.chain.mineTo(20n);
    s.readerOptions.finalized = 16n;
    assert.equal((await s.indexer.syncOnce()).reorgedTo, 12n);
    assert.equal((await s.cursor())?.finalizedNumber, 16n);
    // The provider gives no finality from here on.
    s.readerOptions.finalized = null;
    assert.equal((await s.indexer.syncOnce()).advancedTo, 20n);
    s.chain.rewind(15n);
    s.chain.mineTo(22n);
    assert.equal((await s.indexer.syncOnce()).gateReason, "FINALIZED_CONFLICT");
  } finally {
    await s.close();
  }
});
test("a block replaced before its height was final is rolled back, also when the indexer returns after that", async () => {
  const s = await setup({ reader: { finalized: 12n }, empty: true });
  try {
    assert.equal((await s.indexer.syncOnce()).advancedTo, 14n);
    // While the indexer is away, block 14 is replaced and its height becomes final.
    s.chain.rewind(13n);
    s.chain.mineTo(20n);
    s.readerOptions.finalized = 16n;
    assert.equal((await s.indexer.syncOnce()).reorgedTo, 12n);
    assert.equal((await s.indexer.syncOnce()).advancedTo, 20n);
    assert.equal((await s.cursor())?.gateReason, null);
    assert.equal((await s.cursor())?.blockHash, s.chain.at(20n)?.hash);
  } finally {
    await s.close();
  }
});
test("mid-range branch changes leave cursor and journal untouched", async () => {
  const s = await setup();
  try {
    s.readerOptions.afterLogs = () => {
      s.chain.rewind(9n);
      s.chain.mineTo(14n);
    };
    assert.equal((await s.indexer.syncOnce()).advancedTo, null);
    assert.equal((await s.cursor())?.blockNumber, 9n);
    assert.equal((await s.store.loadCanonicalEvents("d1")).length, 0);
  } finally {
    await s.close();
  }
});
test("logs of another branch than the headers commit nothing", async () => {
  const s = await setup();
  try {
    s.readerOptions.agrees = () => true;
    const left = s.chain.snapshot();
    s.chain.rewind(9n);
    s.chain.mine([makerDeposited(1n)]);
    s.chain.mineTo(14n);
    const now = s.chain.snapshot();
    // Only the logs come from the branch that the chain has left: every header is the same both times it is read.
    s.readerOptions.afterBlock = (n) => {
      if (n !== 14n) return;
      delete s.readerOptions.afterBlock;
      s.chain.restore(left);
    };
    s.readerOptions.afterLogs = () => s.chain.restore(now);
    assert.equal((await s.indexer.syncOnce()).advancedTo, null);
    assert.equal(s.readerOptions.afterBlock, undefined);
    assert.equal((await s.cursor())?.blockNumber, 9n);
    assert.equal((await s.store.loadCanonicalEvents("d1")).length, 0);
  } finally {
    await s.close();
  }
});
test("a cursor whose block is replaced after it was compared commits nothing", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    s.chain.mineTo(16n);
    s.readerOptions.agrees = () => true;
    // Everything after the cursor is read from the new branch, and stays the same.
    s.readerOptions.afterBlock = (n) => {
      if (n !== 14n) return;
      delete s.readerOptions.afterBlock;
      s.chain.rewind(13n);
      s.chain.mineTo(16n);
    };
    assert.equal((await s.indexer.syncOnce()).advancedTo, null);
    assert.equal(s.readerOptions.afterBlock, undefined);
    assert.equal((await s.cursor())?.blockNumber, 14n);
  } finally {
    await s.close();
  }
});
test("a branch that changes between the two reads of the headers commits nothing", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    s.chain.mine([quoteFilled(2)]);
    s.chain.mine([quoteFilled(3)]);
    s.readerOptions.agrees = () => true;
    // Block 15 is not the end of the range, so its first read is the last one of the first pass.
    s.readerOptions.afterBlock = (n) => {
      if (n !== 15n) return;
      delete s.readerOptions.afterBlock;
      s.chain.rewind(14n);
      s.chain.mineTo(16n);
    };
    assert.equal((await s.indexer.syncOnce()).advancedTo, null);
    assert.equal(s.readerOptions.afterBlock, undefined);
    assert.equal((await s.cursor())?.blockNumber, 14n);
    assert.equal((await s.store.loadCanonicalEvents("d1")).length, 4);
  } finally {
    await s.close();
  }
});
test("projection drift refolds the journal and repairs every changed row", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    await s.t.pool.query(
      "UPDATE protocol.makers SET data=jsonb_set(data,'{freeMicros}', '\"7\"')",
    );
    await s.t.pool.query("DELETE FROM protocol.positions");
    s.chain.mine();
    assert.equal((await s.indexer.syncOnce()).gateReason, null);
    assert.deepEqual(
      await s.store.loadProjection("d1"),
      foldProtocolEvents(s.chain.allEvents(), presets.alpha, UNIT_6),
    );
  } finally {
    await s.close();
  }
});
test("contradictory events, missing logs and mismatching views fail closed", async () => {
  for (const mode of ["event", "logs", "views"]) {
    const s = await setup();
    try {
      await s.indexer.syncOnce();
      s.chain.mine(mode === "event" ? [quoteFilled(1)] : [quoteFilled(2)]);
      if (mode === "logs") s.readerOptions.omitLogs = true;
      if (mode === "views") s.readerOptions.agrees = () => false;
      assert.equal(
        (await s.indexer.syncOnce()).gateReason,
        "PROJECTION_MISMATCH",
      );
      assert.equal((await s.cursor())?.blockNumber, 14n);
    } finally {
      await s.close();
    }
  }
});
test("idle polls keep a mismatch gate; a verified advancing range clears it", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    await s.t.pool.query(
      "UPDATE chain.cursors SET gate_reason='PROJECTION_MISMATCH'",
    );
    const cursor = await s.cursor();
    await s.indexer.syncOnce();
    assert.deepEqual(await s.cursor(), cursor);
    s.chain.mine();
    assert.equal((await s.indexer.syncOnce()).gateReason, null);
  } finally {
    await s.close();
  }
});
test("rebuild verifies, fences and repairs missing rows", async () => {
  const s = await setup();
  try {
    await s.indexer.syncOnce();
    await s.t.pool.query("DELETE FROM protocol.positions");
    const check = await rebuildChainProjection(s.store, "d1", {
      verify: true,
      workerId: "v",
    });
    assert.equal(check.rewritten, false);
    assert.equal(check.differences.length, 2);
    await assert.rejects(
      rebuildChainProjection(s.store, "d1", { verify: false, workerId: "v" }),
      /CHAIN_INDEX_LEASE_HELD/,
    );
    const lease = (await s.store.claimLease("d1", "w1", 1000))!;
    await s.store.releaseLease(lease);
    assert.equal(
      (
        await rebuildChainProjection(s.store, "d1", {
          verify: false,
          workerId: "v",
        })
      ).rewritten,
      true,
    );
    assert.deepEqual(
      (
        await rebuildChainProjection(s.store, "d1", {
          verify: true,
          workerId: "v",
        })
      ).differences,
      [],
    );
  } finally {
    await s.close();
  }
});
test("mainnet and other chains are refused before writes", async () => {
  for (const chainId of [8453, 1]) {
    const s = await setup({ reader: { chainId } });
    try {
      await assert.rejects(
        s.indexer.syncOnce(),
        chainId === 8453 ? /MAINNET_REFUSED/ : /CHAIN_ID_MISMATCH/,
      );
      assert.equal(await s.cursor(), null);
    } finally {
      await s.close();
    }
  }
});
test("stopped loop and aborted sync do not advance", async () => {
  const s = await setup();
  try {
    const c = new AbortController();
    c.abort();
    await assert.rejects(s.indexer.syncOnce(c.signal));
    const loop = startChainIndexer({
      indexer: s.indexer,
      pollIntervalMs: 10,
      signal: c.signal,
    });
    await loop.stop();
    assert.equal(await s.cursor(), null);
  } finally {
    await s.close();
  }
});
test("index health refuses missing and stale cursors", () => {
  assert.equal(chainIndexHealth("d", null, new Date()).ready, false);
});

test("index health uses 30-second timestamp lag, stopped-index and gate boundaries", () => {
  const now = new Date();
  const cursor = {
    deploymentId: "d1",
    blockNumber: 10n,
    blockHash: "0x11",
    blockTimestamp: 1000n,
    headNumber: 11n,
    headTimestamp: 1030n,
    finalizedNumber: null,
    syncedAt: now,
    gateReason: null,
    version: 0n,
  };
  assert.equal(chainIndexHealth("d1", cursor, now).ready, true);
  assert.equal(
    chainIndexHealth("d1", { ...cursor, headTimestamp: 1031n }, now).ready,
    false,
  );
  assert.equal(
    chainIndexHealth(
      "d1",
      { ...cursor, syncedAt: new Date(now.getTime() - 31_000) },
      now,
    ).ready,
    false,
  );
  assert.equal(
    chainIndexHealth("d1", { ...cursor, gateReason: "REORG_IN_PROGRESS" }, now)
      .ready,
    false,
  );
});
