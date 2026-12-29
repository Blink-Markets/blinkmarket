import { protocolManifest, seedProtocolDeployment } from "./helpers/protocol-index.ts";
import { presets } from "../packages/schemas/src/protocol-params.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createTestDatabase } from "./helpers/database.js";
import { seedChain } from "./helpers/protocol-fixture.js";
import { postgresAlertEvaluateStore } from "../packages/adapters/src/alert-evaluate-store.js";
import { alertPayload } from "../packages/adapters/src/alert-payload.js";
import { dispatchOutbox } from "../packages/adapters/src/outbox-dispatcher.js";
import { postgresJobQueue } from "../packages/adapters/src/job-queue.js";
import { httpRpcProbe } from "../packages/adapters/src/rpc-probe.js";
import {
  createAlertEvaluateHandler,
  decideEpisodeChanges,
} from "../packages/application/src/alert-evaluate.js";
import {
  handlers,
  registerAlertEvaluate,
  scheduleAlertEvaluate,
} from "../apps/worker/src/handlers.js";
import { alertEvaluateConfig } from "../apps/worker/src/config.js";
import type { RpcProbe, RpcProbeResult } from "../packages/ports/src/index.js";

const DEPLOYMENT = "alerts";
const MINUTE = 60;
const policy = { reAlertMs: 60 * 60_000, rpcFailures: 3 };

async function world(
  options: {
    rpc?: RpcProbe | null;
    deploymentIds?: string[] | null;
    markets?: boolean;
    onError?: (code: string) => void;
  } = {},
) {
  const t = await createTestDatabase();
  await seedProtocolDeployment(t.pool, DEPLOYMENT);
  if (options.markets !== false)
    await seedChain(t.pool, { deploymentId: DEPLOYMENT });
  await t.pool.query(
    `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
     VALUES($1,10,decode(repeat('11',32),'hex'),1000,10,blink.now())`,
    [DEPLOYMENT],
  );
  // The seeded hardDeadline is centuries after this cursor. Leave it on the class A bound
  // so the shared harness is not itself a deadline_far incident. Equality stays quiet.
  await t.pool.query(
    `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${1000 + 2_592_000})
     WHERE deployment_id=$1`,
    [DEPLOYMENT],
  );
  await t.setRole("blink_worker");
  const handler = createAlertEvaluateHandler({
    store: postgresAlertEvaluateStore(t.pool, {
      onError: options.onError,
      jobLock: false,
    }),
    rpc: options.rpc ?? null,
    policy,
    deploymentIds:
      options.deploymentIds === undefined
        ? [DEPLOYMENT]
        : options.deploymentIds,
  });
  const owner = async <T>(run: () => Promise<T>) => {
    await t.setRole(null);
    try {
      return await run();
    } finally {
      await t.setRole("blink_worker");
    }
  };
  // Fixture writes; parameterless text may hold several statements.
  const sql = (text: string, params?: unknown[]) =>
    owner(async () => {
      if (params) await t.pool.query(text, params);
      else await t.db.exec(text);
    });
  const freshCursor = () =>
    sql(
      "UPDATE chain.cursors SET synced_at=blink.now(),head_timestamp=block_timestamp,head_number=block_number WHERE deployment_id=$1",
      [DEPLOYMENT],
    );
  return {
    t,
    owner,
    sql,
    freshCursor,
    /** Moves the business clock; the cursor stays fresh unless `stale` is set. */
    async clock(seconds: number, stale = false) {
      await t.db.exec(`SET blink.test_clock_offset_seconds='${seconds}'`);
      if (!stale) await freshCursor();
    },
    async run() {
      const queue = postgresJobQueue(t.pool);
      // Each run is a job of its own; the scheduler's 60 s bucket is exercised separately.
      await t.pool.query(
        "INSERT INTO operations.jobs(id,type,dedupe_key,payload,state) VALUES($1,'alert.evaluate',$2,'{}','QUEUED')",
        [randomUUID(), randomUUID()],
      );
      for (;;) {
        const job = await queue.lease("test", ["alert.evaluate"], 60_000);
        if (!job) break;
        await handler({ job, signal: new AbortController().signal });
        await queue.complete(job);
      }
    },
    async alerts(family?: string) {
      const { rows } = await t.pool.query(
        `SELECT event_type,aggregate_id,event_version::text AS version,payload FROM operations.outbox
         WHERE event_type LIKE 'alert.%' ${family ? "AND event_type=$1" : ""} ORDER BY created_at,id`,
        family ? ["alert." + family] : [],
      );
      return rows.map((row) => ({ ...row.payload, version: row.version }));
    },
    close: () => t.close(),
  };
}

const states = (alerts: { state: string }[]) => alerts.map((a) => a.state);

test("episode lifecycle: OPEN once, no duplicate across ticks, STILL_OPEN after the interval, CLEARED once", async () => {
  const w = await world();
  try {
    const gate = (reason: string | null) =>
      w.sql(
        "UPDATE protocol.makers SET data=data||jsonb_build_object('globalPaused',($2::text IS NOT NULL)) WHERE deployment_id=$1",
        [DEPLOYMENT, reason],
      );
    await gate("OVERCOMMITTED");
    await w.run();
    await w.run();
    await w.run();
    let pool = await w.alerts("pause");
    assert.deepEqual(states(pool), ["OPEN"]);
    assert.equal(pool[0].family, "pause");
    assert.equal(pool[0].subject, "global");
    assert.equal(pool[0].reason, "GLOBAL_PAUSED");
    assert.equal(pool[0].deploymentId, DEPLOYMENT);
    assert.match(pool[0].since, /^[0-9]+$/);
    // Still inside the interval 59 minutes later: nothing new.
    await w.clock(59 * MINUTE);
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    // Past the interval: one re-alert, then quiet again until the next interval.
    await w.clock(61 * MINUTE);
    await w.run();
    await w.run();
    pool = await w.alerts("pause");
    assert.deepEqual(states(pool), ["OPEN", "STILL_OPEN"]);
    assert.equal(pool[1].since, pool[0].since);
    await w.clock(100 * MINUTE);
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN", "STILL_OPEN"]);
    // The condition ends: CLEARED exactly once.
    await gate(null);
    await w.run();
    await w.run();
    pool = await w.alerts("pause");
    assert.deepEqual(states(pool), ["OPEN", "STILL_OPEN", "CLEARED"]);
    assert.equal(pool[2].since, pool[0].since);
    // A new incident is a new episode with a new OPEN.
    await gate("OVERCOMMITTED");
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), [
      "OPEN",
      "STILL_OPEN",
      "CLEARED",
      "OPEN",
    ]);
    const { rows } = await w.t.pool.query(
      "SELECT active,alert_seq::text FROM operations.alert_episodes WHERE family='pause'",
    );
    assert.deepEqual(rows, [{ active: true, alert_seq: "4" }]);
  } finally {
    await w.close();
  }
});

test("alert.pause fires from the indexed global and per-market pause projection", async () => {
  const w = await world();
  try {
    await w.sql(
      `UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true);
       UPDATE protocol.makers SET data=data||jsonb_build_object('globalPaused',true)`,
    );
    await w.run();
    const open = await w.alerts("pause");
    assert.deepEqual(open.map((a) => [a.subject, a.reason, a.state]).sort(), [
      ["global", "GLOBAL_PAUSED", "OPEN"],
      ["market:1", "MARKET_PAUSED", "OPEN"],
    ]);
    await w.sql(
      `UPDATE protocol.markets SET data=data||jsonb_build_object('paused',false); UPDATE protocol.makers SET data=data||jsonb_build_object('globalPaused',false)`,
    );
    await w.run();
    const all = await w.alerts("pause");
    assert.deepEqual(
      all
        .slice(2)
        .map((a) => [a.subject, a.state])
        .sort(),
      [
        ["global", "CLEARED"],
        ["market:1", "CLEARED"],
      ],
    );
  } finally {
    await w.close();
  }
});

test("alert.fees_undistributed is informational, names the market, waits a day and clears when fees are distributed", async () => {
  const w = await world();
  try {
    // Finalized ten minutes short of a day ago, by the database clock.
    const FINALIZED_AT = Math.floor(Date.now() / 1000) - 86_400 + 600;
    await w.sql(
      `INSERT INTO chain.blocks(deployment_id,number,hash,parent_hash,timestamp,canonical)
         VALUES('${DEPLOYMENT}',5,decode(repeat('55',32),'hex'),decode(repeat('44',32),'hex'),${FINALIZED_AT},true);
       INSERT INTO protocol.events(deployment_id,block_hash,block_number,tx_hash,tx_index,log_index,emitter,contract,name,args,canonical)
         VALUES('${DEPLOYMENT}',decode(repeat('55',32),'hex'),5,decode(repeat('66',32),'hex'),0,0,
           decode(repeat('77',20),'hex'),'MARKETS','MarketFinalized','{"marketId":"1","outcome":"YES"}',true);
       UPDATE protocol.markets SET data=data||jsonb_build_object('state','FINAL','feePoolMicros','4000')`,
    );
    await w.run();
    assert.deepEqual(await w.alerts("fees_undistributed"), []);
    // Twenty minutes later it is a day and ten minutes old.
    await w.clock(1200);
    await w.run();
    await w.run();
    const open = await w.alerts("fees_undistributed");
    assert.deepEqual(
      open.map((a) => [a.subject, a.reason, a.state, a.family]),
      [["market:1", "FEES_UNDISTRIBUTED", "OPEN", "fees_undistributed"]],
    );
    // Delivery marks it informational and keeps it free of text.
    const delivered = alertPayload(randomUUID(), "alert.fees_undistributed", open[0]);
    assert.equal(delivered.severity, "info");
    assert.equal(delivered.subject, "market:1");
    assert.equal(
      alertPayload(randomUUID(), "alert.jobs_dead", { family: "jobs_dead" }).severity,
      undefined,
    );
    // Anyone distributes the fees: the episode clears.
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('feesDistributed',true,'feePoolMicros','0')",
    );
    await w.run();
    assert.deepEqual(states(await w.alerts("fees_undistributed")), ["OPEN", "CLEARED"]);
  } finally {
    await w.close();
  }
});

test("alert.indexer_lag uses the health freshness rule and carries block numbers", async () => {
  const w = await world();
  try {
    await w.run();
    assert.deepEqual(await w.alerts("indexer_lag"), []);
    // More than 30 timestamp seconds behind the head.
    await w.sql(
      "UPDATE chain.cursors SET head_number=block_number+4,head_timestamp=block_timestamp+31",
    );
    await w.run();
    let lag = await w.alerts("indexer_lag");
    assert.deepEqual(states(lag), ["OPEN"]);
    assert.equal(lag[0].reason, "LAG_BLOCKS");
    assert.equal(lag[0].blockNumber, "10");
    assert.equal(lag[0].headNumber, "14");
    // Healthy again, then stopped for more than 30 seconds.
    await w.freshCursor();
    await w.run();
    await w.clock(31, true);
    await w.run();
    lag = await w.alerts("indexer_lag");
    assert.deepEqual(states(lag), ["OPEN", "CLEARED", "OPEN"]);
    assert.equal(lag[2].reason, "STALE_CURSOR");
    // A gated cursor reports the gate (a reason change, announced after 10 minutes).
    await w.clock(41 * MINUTE, true);
    await w.sql(
      "UPDATE chain.cursors SET synced_at=blink.now(),gate_reason='REORG_IN_PROGRESS'",
    );
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("indexer_lag")), [
      "OPEN",
      "CLEARED",
      "OPEN",
      "STILL_OPEN",
    ]);
    await w.sql("UPDATE chain.cursors SET gate_reason=NULL");
    await w.run();
    assert.equal((await w.alerts("indexer_lag")).at(-1).state, "CLEARED");
  } finally {
    await w.close();
  }
});

const scripted = (...results: RpcProbeResult[]): RpcProbe => ({
  async probe() {
    return results.shift() ?? { ok: true };
  },
});

test("alert.rpc opens after 3 consecutive probe failures, a success resets the streak and clears", async () => {
  const fail: RpcProbeResult = { ok: false, reason: "RPC_UNREACHABLE" };
  const w = await world({
    rpc: scripted(fail, fail, { ok: true }, fail, fail, fail, fail, {
      ok: true,
    }),
  });
  try {
    await w.run();
    await w.run();
    assert.deepEqual(await w.alerts("rpc"), []);
    await w.run(); // success resets the streak
    await w.run();
    await w.run();
    assert.deepEqual(await w.alerts("rpc"), []);
    await w.run(); // third consecutive failure
    let rpc = await w.alerts("rpc");
    assert.deepEqual(states(rpc), ["OPEN"]);
    assert.equal(rpc[0].subject, "rpc");
    assert.equal(rpc[0].reason, "RPC_UNREACHABLE");
    assert.equal(rpc[0].failures, "3");
    await w.run(); // fourth failure: still the same episode
    assert.deepEqual(states(await w.alerts("rpc")), ["OPEN"]);
    await w.run(); // first success clears
    rpc = await w.alerts("rpc");
    assert.deepEqual(states(rpc), ["OPEN", "CLEARED"]);
    const { rows } = await w.t.pool.query(
      "SELECT active,consecutive_failures FROM operations.alert_episodes WHERE family='rpc'",
    );
    assert.deepEqual(rows, [{ active: false, consecutive_failures: 0 }]);
  } finally {
    await w.close();
  }
});

test("without a configured RPC the rpc family is not evaluated", async () => {
  const w = await world({ rpc: null });
  try {
    await w.run();
    assert.equal(
      (
        await w.t.pool.query(
          "SELECT count(*)::int AS n FROM operations.alert_episodes WHERE family='rpc'",
        )
      ).rows[0].n,
      0,
    );
    assert.deepEqual(await w.alerts("rpc"), []);
  } finally {
    await w.close();
  }
});

test("the RPC probe reports a closed port, a wrong chain, bad answers and a hang as fixed codes", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const closedPort = (closed.address() as { port: number }).port;
  closed.close();
  await once(closed, "close");
  const signal = new AbortController().signal;
  assert.deepEqual(
    await httpRpcProbe(`http://127.0.0.1:${closedPort}/key-secret`).probe(
      signal,
    ),
    { ok: false, reason: "RPC_UNREACHABLE" },
  );
  let mode = "ok";
  let chain = "0x14a34";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (mode === "hang") return;
      if (mode === "500") return void response.writeHead(500).end("secret");
      if (mode === "garbage") return void response.end("not json secret");
      const { id, method } = JSON.parse(body);
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: method === "eth_chainId" ? chain : "0x10",
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.deepEqual(await httpRpcProbe(url).probe(signal), { ok: true });
    chain = "0x1";
    assert.deepEqual(await httpRpcProbe(url).probe(signal), {
      ok: false,
      reason: "RPC_WRONG_CHAIN",
    });
    mode = "garbage";
    assert.deepEqual(await httpRpcProbe(url).probe(signal), {
      ok: false,
      reason: "RPC_BAD_RESPONSE",
    });
    mode = "500";
    assert.deepEqual(await httpRpcProbe(url).probe(signal), {
      ok: false,
      reason: "RPC_UNREACHABLE",
    });
    mode = "hang";
    const started = Date.now();
    assert.deepEqual(
      await httpRpcProbe(url, { timeoutMs: 100 }).probe(signal),
      {
        ok: false,
        reason: "RPC_UNREACHABLE",
      },
    );
    assert.ok(Date.now() - started < 3000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("alert.evaluate runs with infrastructure configuration only", async () => {
  const w = await world();
  try {
    delete handlers["alert.evaluate"];
    registerAlertEvaluate(
      w.t.pool,
      alertEvaluateConfig({ BLINK_DEPLOYMENT_ID: DEPLOYMENT }),
      { jobLock: false },
    );
    await deadJob(w, "forecast.schedule", 5);
    await scheduleAlertEvaluate(w.t.pool);
    await scheduleAlertEvaluate(w.t.pool);
    const queue = postgresJobQueue(w.t.pool);
    const job = await queue.lease("worker", ["alert.evaluate"], 60_000);
    assert.ok(job);
    assert.equal(await queue.lease("worker", ["alert.evaluate"], 60_000), null);
    await handlers["alert.evaluate"]!({
      job,
      signal: new AbortController().signal,
    });
    assert.deepEqual(states(await w.alerts("jobs_dead")), ["OPEN"]);
  } finally {
    delete handlers["alert.evaluate"];
    await w.close();
  }
});

test("without a configured deployment every registered protocol deployment is evaluated", async () => {
  const w = await world({ deploymentIds: null });
  try {
    await deadJob(w, "forecast.schedule", 5);
    await w.run();
    assert.equal((await w.alerts("jobs_dead")).length, 1);
  } finally {
    await w.close();
  }
});

test("a failed observation neither clears nor emits anything", async () => {
  const calls: string[] = [];
  const handler = createAlertEvaluateHandler({
    store: {
      tryLock: async () => ({ release: async () => {} }),
      deployments: async () => ["d"],
      observe: async () => {
        throw new Error("DATABASE_DOWN");
      },
      transition: async () => {
        calls.push("transition");
        return [];
      },
    },
    rpc: null,
    policy,
    deploymentIds: null,
  });
  await assert.rejects(
    handler({ job: {} as never, signal: new AbortController().signal }),
    /DATABASE_DOWN/,
  );
  assert.deepEqual(calls, []);
});

test("the episode row and its outbox alert commit together", async () => {
  const w = await world();
  try {
    await deadJob(w, "forecast.schedule", 5);
    // The alert cannot be written, so the episode must not be either.
    await w.sql("REVOKE INSERT ON operations.outbox FROM blink_worker");
    await assert.rejects(w.run());
    const { rows } = await w.t.pool.query(
      "SELECT count(*)::int AS n FROM operations.alert_episodes WHERE family='jobs_dead'",
    );
    assert.equal(rows[0].n, 0);
  } finally {
    await w.close();
  }
});

test("alert_episodes is readable and writable by the worker login only", async () => {
  const w = await world();
  try {
    await w.t.pool.query("SELECT count(*) FROM operations.alert_episodes");
    for (const role of ["blink_api", "blink_indexer"]) {
      await w.t.setRole(role);
      await assert.rejects(
        w.t.pool.query("SELECT 1 FROM operations.alert_episodes"),
        /permission denied/,
        role,
      );
    }
    await w.t.setRole("blink_worker");
  } finally {
    await w.close();
  }
});

test("episode alerts reach delivery through a closed allow-list: codes and numbers only", async () => {
  const w = await world();
  try {
    await deadJob(w, "forecast.schedule", 5);
    await w.run();
    // A hostile or buggy row cannot smuggle text through the projection.
    await w.t.pool.query(
      "INSERT INTO operations.outbox(id,event_type,aggregate_id,event_version,payload) VALUES($1,'alert.hostile','hostile',1,$2)",
      [
        randomUUID(),
        {
          deploymentId: DEPLOYMENT,
          family: "not_a_family",
          state: "FINE",
          subject: "Free Text With Spaces",
          reason: "lower case reason https://secret.example",
          since: "yesterday",
          count: "12 apples",
          jobTypes: ["forecast.schedule", "https://secret.example", 7],
          error: "stack trace",
          evidence: "private",
          apiKey: "key",
        },
      ],
    );
    assert.equal(await dispatchOutbox(w.t.pool, {}), 2);
    const queue = postgresJobQueue(w.t.pool);
    const payloads = [];
    for (;;) {
      const job = await queue.lease("test", ["alert.deliver"], 60_000);
      if (!job) break;
      payloads.push(job.payload);
      await queue.complete(job);
    }
    const real = payloads.find((p) => p.type === "alert.jobs_dead")!;
    assert.deepEqual(
      { ...real, dedupeKey: "k", since: "s" },
      {
        dedupeKey: "k",
        type: "alert.jobs_dead",
        family: "jobs_dead",
        state: "OPEN",
        subject: "jobs",
        reason: "DEAD_JOBS",
        since: "s",
        count: "1",
        jobTypes: ["forecast.schedule"],
      },
    );
    const hostile = payloads.find((p) => p.type === "alert.hostile")!;
    assert.deepEqual(Object.keys(hostile).sort(), [
      "dedupeKey",
      "deploymentId",
      "jobTypes",
      "type",
    ]);
    assert.deepEqual(hostile.jobTypes, ["forecast.schedule"]);
    assert.equal(JSON.stringify(payloads).includes("secret"), false);
    // The projection is closed for any input.
    assert.deepEqual(
      Object.keys(
        alertPayload(randomUUID(), "alert.rpc", {
          url: "x",
          reason: "RPC_UNREACHABLE",
        }),
      ).sort(),
      ["dedupeKey", "reason", "type"],
    );
  } finally {
    await w.close();
  }
});

test("episode transitions are decided from the stored state only", () => {
  const now = new Date(10_000_000);
  const ep = (patch = {}) => ({
    family: "jobs_dead" as const,
    subject: "jobs",
    active: true,
    reason: "DEAD_JOBS",
    openedAt: new Date(now.getTime() - 1000),
    lastAlertAt: new Date(now.getTime() - 1000),
    consecutiveFailures: 0,
    lastCount: 0,
    ...patch,
  });
  const seen = {
    family: "jobs_dead" as const,
    subject: "jobs",
    reason: "DEAD_JOBS",
  };
  const base = {
    evaluated: ["jobs_dead"] as const,
    now,
    policy,
    rpc: null,
  };
  assert.deepEqual(
    decideEpisodeChanges({ ...base, episodes: [ep()], observations: [seen] }),
    [],
  );
  assert.deepEqual(
    decideEpisodeChanges({
      ...base,
      episodes: [ep({ active: false })],
      observations: [seen],
    }).map((c) => c.emit?.state),
    ["OPEN"],
  );
  // A new reason inside an open episode is announced, but at most every 10 minutes.
  const reasoned = { ...seen, reason: "OTHER_REASON" };
  assert.deepEqual(
    decideEpisodeChanges({
      ...base,
      episodes: [ep({ lastAlertAt: new Date(now.getTime() - 11 * 60_000) })],
      observations: [reasoned],
    }).map((c) => [c.emit?.state, c.reason]),
    [["STILL_OPEN", "OTHER_REASON"]],
  );
  assert.deepEqual(
    decideEpisodeChanges({
      ...base,
      episodes: [ep()],
      observations: [reasoned],
    }),
    [],
  );
  // The clear is limited to the families that were evaluated.
  assert.deepEqual(
    decideEpisodeChanges({
      ...base,
      episodes: [ep({ family: "rpc", subject: "rpc" })],
      observations: [],
    }),
    [],
  );
});

test("alert.evaluate configuration has defaults, reuses the worker RPC and fails closed on bad values", () => {
  assert.deepEqual(alertEvaluateConfig({}), {
    rpcUrl: null,
    deploymentIds: null,
    rpcFailures: 3,
    reAlertMs: 60 * 60_000,
  });
  assert.deepEqual(
    alertEvaluateConfig({
      BASE_SEPOLIA_RPC_URL: "http://127.0.0.1:8545",
      BLINK_DEPLOYMENT_ID: "base-sepolia-1",
      ALERT_RPC_FAILURES: "5",
      ALERT_REALERT_MINUTES: "30",
    }),
    {
      rpcUrl: "http://127.0.0.1:8545",
      deploymentIds: ["base-sepolia-1"],
      rpcFailures: 5,
      reAlertMs: 30 * 60_000,
    },
  );
  for (const env of [
    { ALERT_RPC_FAILURES: "0" },
    { ALERT_RPC_FAILURES: "many" },
    { ALERT_REALERT_MINUTES: "-1" },
    { ALERT_REALERT_MINUTES: "99999" },
    { BASE_SEPOLIA_RPC_URL: "not a url" },
    { BASE_SEPOLIA_RPC_URL: "ftp://rpc.invalid" },
    { BASE_SEPOLIA_RPC_URL: "https://name:secret@rpc.invalid" },
    { BLINK_DEPLOYMENT_ID: "bad id!" },
  ])
    assert.throws(
      () => alertEvaluateConfig(env),
      /^Error: INVALID_ALERT_EVALUATE_CONFIGURATION$/,
      JSON.stringify(env),
    );
});

// --- Fix round 1: unknown is not inactive, no truncation, windowed growth families, global scope ---

const failing = (n: number): RpcProbe =>
  scripted(
    ...Array.from({ length: n }, () => ({
      ok: false as const,
      reason: "RPC_UNREACHABLE",
    })),
  );
const deadJob = (w: Awaited<ReturnType<typeof world>>, type: string, age = 0) =>
  w.sql(
    "INSERT INTO operations.jobs(id,type,dedupe_key,payload,state,finished_at) VALUES($1,$2,$3,'{}','DEAD',blink.now()-$4*interval '1 second')",
    [randomUUID(), type, randomUUID(), age],
  );

test("a gated or missing chain cursor makes pause unknown: no CLEARED, no second OPEN", async () => {
  const w = await world();
  try {
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true)",
    );
    await w.sql("UPDATE chain.cursors SET block_timestamp=4601");
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    await w.sql("UPDATE chain.cursors SET gate_reason='REORG_IN_PROGRESS'");
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    // The indexer's own problem is still reported, by its own family.
    assert.equal(
      (await w.alerts("indexer_lag"))[0].reason,
      "REORG_IN_PROGRESS",
    );
    await w.clock(11 * MINUTE, true); // a reason change is announced at most every 10 minutes
    await w.sql("DELETE FROM chain.cursors");
    await w.run();
    assert.equal(
      (await w.alerts("indexer_lag")).at(-1).reason,
      "CURSOR_MISSING",
    );
    await w.sql(
      `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
       VALUES('${DEPLOYMENT}',10,decode(repeat('11',32),'hex'),4601,10,blink.now())`,
    );
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    // Once the source is readable and the market is no longer due, it does clear.
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('state','FINAL')",
    );
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN", "CLEARED"]);
  } finally {
    await w.close();
  }
});

test("episodes beyond 1000 historical rows never cause a duplicate OPEN or stall the rpc streak", async () => {
  const w = await world({ rpc: failing(10) });
  try {
    await w.sql(
      `INSERT INTO operations.alert_episodes(deployment_id,family,subject,active,reason,opened_at,last_alert_at)
       SELECT '${DEPLOYMENT}','pause','market:'||g,false,'MARKET_PAUSED',blink.now(),blink.now()
       FROM generate_series(1000,2400) g`,
    );
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true)",
    );
    for (let n = 0; n < 5; n++) await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    const rpc = await w.alerts("rpc");
    assert.deepEqual(states(rpc), ["OPEN"]);
    assert.equal(rpc[0].failures, "3");
  } finally {
    await w.close();
  }
});

test("old inactive episodes are pruned in the evaluation tick, recent ones are kept", async () => {
  const w = await world();
  try {
    await w.sql(
      `INSERT INTO operations.alert_episodes(deployment_id,family,subject,active,reason,opened_at,last_alert_at)
       VALUES('${DEPLOYMENT}','pause','market:98',false,'MARKET_PAUSED',blink.now()-interval '40 days',blink.now()-interval '40 days'),
             ('${DEPLOYMENT}','pause','market:99',false,'MARKET_PAUSED',blink.now()-interval '10 days',blink.now()-interval '10 days')`,
    );
    await w.run();
    const { rows } = await w.t.pool.query(
      "SELECT subject FROM operations.alert_episodes WHERE family='pause' ORDER BY subject",
    );
    assert.deepEqual(rows, [{ subject: "market:99" }]);
  } finally {
    await w.close();
  }
});

test("jobs_dead reports a given-up alert, but never a given-up jobs_dead alert, so an outage does not feed itself", async () => {
  const w = await world();
  try {
    const givenUp = (type: string) =>
      w.sql(
        "INSERT INTO operations.jobs(id,type,dedupe_key,payload,state,finished_at) VALUES($1,'alert.deliver',$2,$3,'DEAD',blink.now())",
        [randomUUID(), randomUUID(), { type }],
      );
    await givenUp("alert.jobs_dead");
    await w.run();
    assert.deepEqual(await w.alerts("jobs_dead"), []);
    await givenUp("alert.pause");
    await w.run();
    const dead = await w.alerts("jobs_dead");
    assert.deepEqual(states(dead), ["OPEN"]);
    assert.equal(dead[0].count, "1");
    assert.deepEqual(dead[0].jobTypes, ["alert.deliver"]);
  } finally {
    await w.close();
  }
});

test("jobs_dead is active for DEAD jobs of the last 24 hours, re-alerts on growth, has no heartbeat, and clears when the window empties", async () => {
  const w = await world();
  try {
    await deadJob(w, "forecast.schedule", 25 * 3600); // too old to count
    await w.run();
    assert.deepEqual(await w.alerts("jobs_dead"), []);
    await deadJob(w, "forecast.schedule", 60);
    await w.run();
    await w.run();
    let dead = await w.alerts("jobs_dead");
    assert.deepEqual(states(dead), ["OPEN"]);
    assert.equal(dead[0].count, "1");
    assert.equal(dead[0].deploymentId, undefined);
    // A new DEAD job is announced at once, with the new count and types.
    await deadJob(w, "evaluation.score", 30);
    await w.run();
    await w.run();
    dead = await w.alerts("jobs_dead");
    assert.deepEqual(states(dead), ["OPEN", "STILL_OPEN"]);
    assert.equal(dead[1].count, "2");
    assert.deepEqual(dead[1].jobTypes, [
      "evaluation.score",
      "forecast.schedule",
    ]);
    // No hourly heartbeat while the count is unchanged.
    await w.clock(3 * 3600);
    await w.run();
    assert.deepEqual(states(await w.alerts("jobs_dead")), [
      "OPEN",
      "STILL_OPEN",
    ]);
    // Jobs age out of the 24 h window: CLEARED.
    await w.clock(26 * 3600);
    await w.run();
    dead = await w.alerts("jobs_dead");
    assert.equal(dead.at(-1).state, "CLEARED");
    assert.equal(dead.filter((a) => a.state === "CLEARED").length, 1);
  } finally {
    await w.close();
  }
});

test("a paused market that resolves clears its pause episode even though the pause flag stays", async () => {
  const w = await world();
  try {
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true)",
    );
    await w.run();
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('state','FINAL')",
    );
    await w.run();
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN", "CLEARED"]);
  } finally {
    await w.close();
  }
});

test("global conditions alert once per tick under one global scope, not once per deployment", async () => {
  const w = await world({ deploymentIds: null, rpc: failing(10) });
  try {
    await w.owner(() => seedProtocolDeployment(w.t.pool, "second"));
    await deadJob(w, "forecast.schedule", 10);
    for (let n = 0; n < 3; n++) await w.run();
    for (const [family, subject] of [
      ["jobs_dead", "jobs"],
      ["rpc", "rpc"],
    ] as const) {
      const sent = (await w.alerts(family)).filter(
        (a) => a.subject === subject,
      );
      assert.deepEqual(states(sent), ["OPEN"], family);
      assert.equal(sent[0].deploymentId, undefined, family);
    }
  } finally {
    await w.close();
  }
});

test("a failing family is unknown and logged by code only; the other families still evaluate", async () => {
  const errors: string[] = [];
  const w = await world({ onError: (code) => errors.push(code) });
  try {
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true)",
    );
    await w.run();
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',false)",
    );
    await w.sql("REVOKE SELECT ON protocol.maker_reads FROM blink_worker");
    await deadJob(w, "forecast.schedule", 10);
    await w.run();
    // The pause family could not be judged: its open episode neither clears nor changes.
    assert.deepEqual(states(await w.alerts("pause")), ["OPEN"]);
    assert.deepEqual(states(await w.alerts("jobs_dead")), ["OPEN"]);
    assert.ok(errors.length > 0);
    for (const code of errors) assert.match(code, /^[A-Z0-9_:a-z]{1,80}$/);
    assert.equal(errors.join().includes("maker_state"), false);
  } finally {
    await w.close();
  }
});

test("more subjects than the bound are truncated, flagged, and never cleared while truncated", async () => {
  const w = await world();
  try {
    await w.sql(
      `INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
       SELECT deployment_id,g::text,data||jsonb_build_object('marketId',g::text,'specHash','0x'||md5('s'||g)||md5('s'||g)),as_of_block_hash FROM protocol.markets,generate_series(2,150) g WHERE key='1'`,
    );
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true)",
    );
    await w.run();
    let pause = await w.alerts("pause");
    assert.equal(pause.length, 100);
    assert.ok(pause.every((a) => a.truncated === true));
    // Market 1 is no longer paused, but while truncated nothing is cleared; the window moves on
    // to market 101, which opens.
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',false) WHERE key::numeric=1",
    );
    await w.run();
    pause = await w.alerts("pause");
    assert.equal(pause.length, 101);
    assert.equal(pause.filter((a) => a.state === "CLEARED").length, 0);
    // Back under the bound: the clearing resumes.
    await w.sql(
      "UPDATE protocol.markets SET data=data||jsonb_build_object('paused',false)",
    );
    await w.run();
    pause = await w.alerts("pause");
    assert.equal(pause.filter((a) => a.state === "CLEARED").length, 101);
  } finally {
    await w.close();
  }
});

test("indexer_lag: exactly 30 timestamp seconds behind is healthy, 31 is lag, a missing cursor is CURSOR_MISSING; unpaused markets never alert", async () => {
  const w = await world();
  try {
    await w.sql(
      "UPDATE chain.cursors SET head_number=block_number+3,head_timestamp=block_timestamp+30",
    );
    await w.run();
    assert.deepEqual(await w.alerts("indexer_lag"), []);
    assert.deepEqual(await w.alerts("pause"), []);
    await w.sql("DELETE FROM chain.cursors");
    await w.run();
    const lag = await w.alerts("indexer_lag");
    assert.equal(lag[0].reason, "CURSOR_MISSING");
    assert.equal(lag[0].blockNumber, undefined);
  } finally {
    await w.close();
  }
});

// --- Fix round 2 ---

test("a subject pruned after 30 quiet days reopens with a delivered OPEN and no identity collision", async () => {
  const w = await world();
  try {
    await deadJob(w, "forecast.schedule", 60);
    await w.run();
    await w.clock(25 * 3600);
    await w.run();
    assert.deepEqual(states(await w.alerts("jobs_dead")), ["OPEN", "CLEARED"]);
    // 31 days later the cleared episode is pruned in the tick.
    await w.clock(31 * 24 * 3600);
    await w.run();
    assert.equal(
      (
        await w.t.pool.query(
          "SELECT count(*)::int AS n FROM operations.alert_episodes WHERE family='jobs_dead'",
        )
      ).rows[0].n,
      0,
    );
    await deadJob(w, "forecast.schedule", 10);
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("jobs_dead")), [
      "OPEN",
      "CLEARED",
      "OPEN",
    ]);
    // Both OPENs are dispatchable: nothing collides on the outbox identity.
    assert.equal(await dispatchOutbox(w.t.pool, {}), 3);
  } finally {
    await w.close();
  }
});

test("a failing scope does not stop the other scopes; the first failure is rethrown afterwards", async () => {
  const seen: string[] = [];
  const handler = createAlertEvaluateHandler({
    store: {
      tryLock: async () => ({ release: async () => {} }),
      deployments: async () => ["d1", "d2"],
      observe: async () => ({ observations: [], unknown: [], truncated: [] }),
      transition: async (scope) => {
        seen.push(scope);
        if (scope === "*" || scope === "d1")
          throw new Error("SCOPE_DOWN:" + scope);
        return [];
      },
    },
    rpc: null,
    policy,
    deploymentIds: null,
  });
  await assert.rejects(
    handler({ job: {} as never, signal: new AbortController().signal }),
    /SCOPE_DOWN:\*/,
  );
  assert.deepEqual(seen, ["*", "d1", "d2"]);
});

test("an alternating rpc reason is announced at most once per 10 minutes", async () => {
  const bad = (reason: string): RpcProbeResult => ({ ok: false, reason });
  const alternating = Array.from({ length: 30 }, (_, n) =>
    bad(n % 2 ? "RPC_BAD_RESPONSE" : "RPC_UNREACHABLE"),
  );
  const w = await world({ rpc: scripted(...alternating) });
  try {
    for (let n = 0; n < 8; n++) await w.run(); // opens at the 3rd probe, then 5 reason flips
    assert.deepEqual(states(await w.alerts("rpc")), ["OPEN"]);
    await w.clock(11 * MINUTE);
    await w.run();
    await w.run();
    const rpc = await w.alerts("rpc");
    assert.deepEqual(states(rpc), ["OPEN", "STILL_OPEN"]);
    assert.notEqual(rpc[1].reason, rpc[0].reason);
  } finally {
    await w.close();
  }
});

// Cursor block_timestamp is 1000 in world(). Remaining time is hardDeadline minus that
// cursor, never blink.now(). Class bounds are the #61 durations, in seconds.
const CURSOR_TIMESTAMP = 1000;
const CLASS_BOUND_SECONDS = { A: 2_592_000, B: 5_184_000, C: 7_776_000 } as const;

async function putMarket(
  w: Awaited<ReturnType<typeof world>>,
  id: number,
  fields: { className: string; state: string; hardDeadline: number },
) {
  const patch = `jsonb_build_object('marketId','${id}','class','${fields.className}','state','${fields.state}','hardDeadline',${fields.hardDeadline})`;
  if (id === 1) {
    await w.sql(
      `UPDATE protocol.markets SET data=data||${patch} WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
    );
    return;
  }
  await w.sql(
    `INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
     SELECT deployment_id,'${id}',data||${patch},as_of_block_hash
     FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
}

test("deadline_far alerts past the class bound and stays quiet on the bound", async () => {
  const w = await world();
  try {
    const T = CURSOR_TIMESTAMP;
    const { A, B, C } = CLASS_BOUND_SECONDS;
    // One second inside, on the bound, and one second outside. Equality stays quiet.
    await putMarket(w, 1, { className: "A", state: "OPEN", hardDeadline: T + A - 1 });
    await putMarket(w, 2, { className: "A", state: "OPEN", hardDeadline: T + A });
    await putMarket(w, 3, { className: "A", state: "OPEN", hardDeadline: T + A + 1 });
    await putMarket(w, 4, { className: "B", state: "OPEN", hardDeadline: T + B });
    await putMarket(w, 5, { className: "B", state: "OPEN", hardDeadline: T + B + 1 });
    await putMarket(w, 6, { className: "C", state: "OPEN", hardDeadline: T + C });
    await putMarket(w, 7, { className: "C", state: "OPEN", hardDeadline: T + C + 1 });
    await putMarket(w, 8, { className: "A", state: "FINAL", hardDeadline: T + A + 1 });
    await putMarket(w, 9, { className: "A", state: "CANCELLED", hardDeadline: T + A + 1 });
    await w.run();
    await w.run();
    const open = await w.alerts("deadline_far");
    assert.deepEqual(
      open.map((a) => [a.subject, a.reason, a.state, a.family]).sort(),
      [
        ["market:3", "DEADLINE_FAR", "OPEN", "deadline_far"],
        ["market:5", "DEADLINE_FAR", "OPEN", "deadline_far"],
        ["market:7", "DEADLINE_FAR", "OPEN", "deadline_far"],
      ],
    );
    for (const alert of open) {
      assert.equal(alertPayload(randomUUID(), "alert.deadline_far", alert).severity, undefined);
    }
    // A class-A bound of business time. The cursor stays put, so the bound does not flip.
    // The jump is past the re-alert interval, which heartbeats STILL_OPEN and does not clear.
    await w.clock(A);
    const cursor = await w.t.pool.query(
      "SELECT block_timestamp::text AS t FROM chain.cursors WHERE deployment_id=$1",
      [DEPLOYMENT],
    );
    assert.equal(Number(cursor.rows[0].t), T);
    await w.run();
    const shifted = await w.alerts("deadline_far");
    assert.deepEqual(
      [...new Set(shifted.map((a) => a.subject))].sort(),
      ["market:3", "market:5", "market:7"],
    );
    assert.ok(shifted.every((a) => a.state === "OPEN" || a.state === "STILL_OPEN"));
  } finally {
    await w.close();
  }
});

test("deadline_far clears when the market is finalized and a gated cursor does not clear it", async () => {
  const w = await world();
  try {
    const far = CURSOR_TIMESTAMP + CLASS_BOUND_SECONDS.A + 1;
    await putMarket(w, 1, { className: "A", state: "OPEN", hardDeadline: far });
    await w.run();
    assert.deepEqual(
      (await w.alerts("deadline_far")).map((a) => [a.subject, a.reason, a.state]),
      [["market:1", "DEADLINE_FAR", "OPEN"]],
    );
    await putMarket(w, 1, { className: "A", state: "FINAL", hardDeadline: far });
    await w.run();
    assert.deepEqual(states(await w.alerts("deadline_far")), ["OPEN", "CLEARED"]);
    // The market is an incident again, then the cursor is gated before that tick.
    // A gated cursor neither opens nor clears.
    await putMarket(w, 1, { className: "A", state: "OPEN", hardDeadline: far });
    await w.sql("UPDATE chain.cursors SET gate_reason='REORG_IN_PROGRESS'");
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("deadline_far")), ["OPEN", "CLEARED"]);
    // Finalizing while the cursor is still gated must not clear the episode that is
    // already open. Re-open it on a readable cursor, gate again, then finalize.
    await w.sql("UPDATE chain.cursors SET gate_reason=NULL");
    await w.run();
    assert.deepEqual(states(await w.alerts("deadline_far")), ["OPEN", "CLEARED", "OPEN"]);
    await w.sql("UPDATE chain.cursors SET gate_reason='REORG_IN_PROGRESS'");
    await putMarket(w, 1, { className: "A", state: "FINAL", hardDeadline: far });
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("deadline_far")), ["OPEN", "CLEARED", "OPEN"]);
  } finally {
    await w.close();
  }
});

test("round_restarted_near_deadline follows the inserted manifest, one second either side, once", async () => {
  const w = await world();
  try {
    // world() inserts presets.alpha. W is that manifest, not a fallback constant.
    const W =
      presets.alpha.commitSeconds + presets.alpha.revealSeconds + presets.alpha.appealSeconds;
    assert.equal(W, 90);
    const T = CURSOR_TIMESTAMP;
    const cases = [
      { id: 1, deadline: T + W, kind: "RESULT", restarted: true, settled: false, state: "OPEN" },
      { id: 2, deadline: T + W + 1, kind: "RESULT", restarted: true, settled: false, state: "OPEN" },
      { id: 3, deadline: T + W - 1, kind: "CREATION", restarted: true, settled: false, state: "OPEN" },
      { id: 4, deadline: T + W - 1, kind: "RESULT", restarted: false, settled: false, state: "OPEN" },
      { id: 5, deadline: T + W, kind: "RESULT", restarted: true, settled: false, state: "FINAL" },
      { id: 6, deadline: T + W, kind: "CREATION", restarted: true, settled: false, state: "CANCELLED" },
      { id: 7, deadline: T + W - 1, kind: "RESULT", restarted: true, settled: true, state: "OPEN" },
    ];
    for (const row of cases) {
      await putMarket(w, row.id, {
        className: "A",
        state: row.state,
        hardDeadline: row.deadline,
      });
      await w.sql(
        `INSERT INTO protocol.disputes(deployment_id,key,data,as_of_block_hash)
         SELECT '${DEPLOYMENT}','${row.id}',
           jsonb_build_object('disputeId','${row.id}','marketId','${row.id}','kind','${row.kind}','settled',${row.settled}),
           as_of_block_hash
         FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
      );
      await w.sql(
        `INSERT INTO protocol.rounds(deployment_id,key,data,as_of_block_hash)
         SELECT '${DEPLOYMENT}','${row.id}:0',
           jsonb_build_object('disputeId','${row.id}','round',0,'restarted',${row.restarted}),
           as_of_block_hash
         FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
      );
    }
    await w.run();
    await w.run();
    const open = await w.alerts("round_restarted_near_deadline");
    assert.deepEqual(
      open.map((a) => [a.subject, a.reason, a.state, a.family]).sort(),
      [
        ["dispute:1", "ROUND_RESTARTED_NEAR_DEADLINE", "OPEN", "round_restarted_near_deadline"],
        ["dispute:3", "ROUND_RESTARTED_NEAR_DEADLINE", "OPEN", "round_restarted_near_deadline"],
      ],
    );
    for (const alert of open) {
      assert.equal(
        alertPayload(randomUUID(), "alert.round_restarted_near_deadline", alert).severity,
        undefined,
      );
    }
    await w.sql(
      `UPDATE protocol.disputes SET data=data||jsonb_build_object('settled',true) WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
    );
    await w.run();
    const after = await w.alerts("round_restarted_near_deadline");
    assert.deepEqual(
      after.filter((a) => a.subject === "dispute:1").map((a) => a.state),
      ["OPEN", "CLEARED"],
    );
    assert.deepEqual(
      after.filter((a) => a.subject === "dispute:3").map((a) => a.state),
      ["OPEN"],
    );
  } finally {
    await w.close();
  }
});

// A second deployment with its own manifest params and its own chain cursor, seeded with
// a copy of the harness market 1. The manifest row is immutable once inserted.
async function addDeployment(
  w: Awaited<ReturnType<typeof world>>,
  id: string,
  options: { params?: Record<string, unknown>; cursorTimestamp?: number } = {},
) {
  const manifest = protocolManifest(id);
  await w.owner(() =>
    seedProtocolDeployment(w.t.pool, id, {
      ...manifest,
      params: { ...manifest.params, ...options.params } as typeof manifest.params,
    }),
  );
  await w.sql(
    `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
     VALUES('${id}',10,decode(repeat('11',32),'hex'),${options.cursorTimestamp ?? CURSOR_TIMESTAMP},10,blink.now());
     INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
     SELECT '${id}',key,data,as_of_block_hash FROM protocol.markets
     WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
}

async function putRestartedDispute(
  w: Awaited<ReturnType<typeof world>>,
  deploymentId: string,
  fields: { settled: boolean } = { settled: false },
) {
  await w.sql(
    `INSERT INTO protocol.disputes(deployment_id,key,data,as_of_block_hash)
     SELECT '${deploymentId}','1',
       jsonb_build_object('disputeId','1','marketId','1','kind','RESULT','settled',${fields.settled}),
       as_of_block_hash FROM protocol.markets WHERE deployment_id='${deploymentId}' AND key='1';
     INSERT INTO protocol.rounds(deployment_id,key,data,as_of_block_hash)
     SELECT '${deploymentId}','1:0',
       jsonb_build_object('disputeId','1','round',0,'restarted',true),
       as_of_block_hash FROM protocol.markets WHERE deployment_id='${deploymentId}' AND key='1'`,
  );
}

test("deadline_far skips an invalid class or hardDeadline, and deployments do not share a cursor or scope", async () => {
  const w = await world({ deploymentIds: null });
  try {
    const T = CURSOR_TIMESTAMP;
    const { A } = CLASS_BOUND_SECONDS;
    // The control market proves the family ran, so the skips below are not a failed family.
    await putMarket(w, 3, { className: "A", state: "OPEN", hardDeadline: T + A + 1 });
    await putMarket(w, 4, { className: "D", state: "OPEN", hardDeadline: T + A * 10 });
    await putMarket(w, 5, { className: "a", state: "OPEN", hardDeadline: T + A * 10 });
    await putMarket(w, 6, { className: "A", state: "OPEN", hardDeadline: T + A * 10 });
    await putMarket(w, 7, { className: "A", state: "OPEN", hardDeadline: T + A * 10 });
    await putMarket(w, 8, { className: "A", state: "OPEN", hardDeadline: T + A * 10 });
    await w.sql(
      `UPDATE protocol.markets SET data=data-'class' WHERE deployment_id='${DEPLOYMENT}' AND key='8';
       UPDATE protocol.markets SET data=data-'hardDeadline' WHERE deployment_id='${DEPLOYMENT}' AND key='6';
       UPDATE protocol.markets SET data=data||'{"hardDeadline":"soon"}' WHERE deployment_id='${DEPLOYMENT}' AND key='7'`,
    );
    // Another deployment with a later cursor: its remaining time is its own, so a market on
    // the bound is quiet there even though it is 100 seconds past the bound from this cursor.
    const T2 = T + 100;
    await addDeployment(w, "second", { cursorTimestamp: T2 });
    await w.sql(
      `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${T2 + A}) WHERE deployment_id='second' AND key='1';
       INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
       SELECT deployment_id,'2',data||jsonb_build_object('marketId','2','hardDeadline',${T2 + A + 1}),as_of_block_hash
       FROM protocol.markets WHERE deployment_id='second' AND key='1'`,
    );
    await w.run();
    await w.run();
    const open = await w.alerts("deadline_far");
    assert.deepEqual(
      open.map((a) => [a.deploymentId, a.subject, a.state]).sort(),
      [
        [DEPLOYMENT, "market:3", "OPEN"],
        ["second", "market:2", "OPEN"],
      ],
    );
  } finally {
    await w.close();
  }
});

test("round_restarted_near_deadline is unknown when a manifest duration is missing or invalid, and stays inside its deployment", async () => {
  const w = await world({ deploymentIds: null });
  try {
    const W =
      presets.alpha.commitSeconds + presets.alpha.revealSeconds + presets.alpha.appealSeconds;
    // Market 1 of every deployment ends inside the alpha window from its cursor.
    const inside = CURSOR_TIMESTAMP + W - 1;
    await w.sql(
      `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${inside}) WHERE deployment_id='${DEPLOYMENT}'`,
    );
    await putRestartedDispute(w, DEPLOYMENT);
    const broken: [string, Record<string, unknown>][] = [
      ["no-commit", { commitSeconds: undefined }],
      ["fractional-reveal", { revealSeconds: 1.5 }],
      ["text-appeal", { appealSeconds: "soon" }],
      ["negative-commit", { commitSeconds: -1 }],
      ["null-reveal", { revealSeconds: null }],
    ];
    for (const [id, params] of broken) {
      await addDeployment(w, id, { params });
      await w.sql(
        `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${inside}) WHERE deployment_id='${id}'`,
      );
      await putRestartedDispute(w, id);
    }
    await w.run();
    await w.run();
    // Only the deployment with a valid manifest opens. The others are unknown, not clear.
    assert.deepEqual(
      (await w.alerts("round_restarted_near_deadline")).map((a) => [a.deploymentId, a.subject, a.state]),
      [[DEPLOYMENT, "dispute:1", "OPEN"]],
    );
  } finally {
    await w.close();
  }
});

test("round_restarted_near_deadline neither clears nor re-opens an open episode when the manifest becomes unreadable", async () => {
  const w = await world();
  try {
    await w.sql(
      `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${CURSOR_TIMESTAMP + 10}) WHERE deployment_id='${DEPLOYMENT}'`,
    );
    await putRestartedDispute(w, DEPLOYMENT);
    await w.run();
    assert.deepEqual(states(await w.alerts("round_restarted_near_deadline")), ["OPEN"]);
    // The manifest is immutable in production; the fixture lifts that to model an unreadable one.
    // The dispute is settled, so a known window would CLEAR the episode.
    await w.sql(
      `ALTER TABLE markets.protocol_deployments DISABLE TRIGGER immutable;
       UPDATE markets.protocol_deployments SET manifest=manifest #- '{params,commitSeconds}' WHERE deployment_id='${DEPLOYMENT}';
       ALTER TABLE markets.protocol_deployments ENABLE TRIGGER immutable;
       UPDATE protocol.disputes SET data=data||jsonb_build_object('settled',true) WHERE deployment_id='${DEPLOYMENT}'`,
    );
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("round_restarted_near_deadline")), ["OPEN"]);
    // With a valid manifest again the settled dispute clears, so the unknown was the only thing holding it.
    await w.sql(
      `ALTER TABLE markets.protocol_deployments DISABLE TRIGGER immutable;
       UPDATE markets.protocol_deployments SET manifest=jsonb_set(manifest,'{params,commitSeconds}',to_jsonb(${presets.alpha.commitSeconds}::int)) WHERE deployment_id='${DEPLOYMENT}';
       ALTER TABLE markets.protocol_deployments ENABLE TRIGGER immutable`,
    );
    await w.run();
    assert.deepEqual(states(await w.alerts("round_restarted_near_deadline")), ["OPEN", "CLEARED"]);
  } finally {
    await w.close();
  }
});

test("the RPC probe refuses mainnet with its own code", async () => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () =>
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: JSON.parse(body).id,
          result: "0x2105",
        }),
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    assert.deepEqual(
      await httpRpcProbe(
        `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      ).probe(new AbortController().signal),
      { ok: false, reason: "MAINNET_REFUSED" },
    );
  } finally {
    server.close();
  }
});

// keeper_overdue uses the chain cursor, not blink.now(). A transition opens only
// after it has been due for more than 600 seconds. Equality stays quiet.
const KEEPER_OVERDUE_SECONDS = 600;

async function putKeeperMarket(
  w: Awaited<ReturnType<typeof world>>,
  id: number,
  fields: {
    state: string;
    hardDeadline?: number;
    openAt?: number;
    creationChallenged?: boolean;
  },
) {
  const hardDeadline = fields.hardDeadline ?? CURSOR_TIMESTAMP + 2_592_000;
  const openAt = fields.openAt ?? 0;
  const challenged = fields.creationChallenged ?? false;
  const patch = `jsonb_build_object('marketId','${id}','state','${fields.state}','hardDeadline',${hardDeadline},'openAt',${openAt},'creationChallenged',${challenged})`;
  if (id === 1) {
    await w.sql(
      `UPDATE protocol.markets SET data=data||${patch} WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
    );
    return;
  }
  await w.sql(
    `INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
     SELECT deployment_id,'${id}',data||${patch},as_of_block_hash
     FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
}

async function putProposal(
  w: Awaited<ReturnType<typeof world>>,
  marketId: number,
  challengeEnd: number,
) {
  await w.sql(
    `INSERT INTO protocol.proposals(deployment_id,key,data,as_of_block_hash)
     SELECT '${DEPLOYMENT}','${marketId}',
       jsonb_build_object('marketId','${marketId}','challengeEnd',${challengeEnd}),
       as_of_block_hash
     FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
}

async function putDisputeRound(
  w: Awaited<ReturnType<typeof world>>,
  marketId: number,
  round: { settled: boolean; restarted: boolean; revealEnd: number; appealEnd: number },
) {
  await w.sql(
    `INSERT INTO protocol.disputes(deployment_id,key,data,as_of_block_hash)
     SELECT '${DEPLOYMENT}','${marketId}',
       jsonb_build_object('disputeId','${marketId}','marketId','${marketId}','settled',false,'currentRound',0),
       as_of_block_hash
     FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
  await w.sql(
    `INSERT INTO protocol.rounds(deployment_id,key,data,as_of_block_hash)
     SELECT '${DEPLOYMENT}','${marketId}:0',
       jsonb_build_object('disputeId','${marketId}','round',0,'settled',${round.settled},'restarted',${round.restarted},'revealEnd',${round.revealEnd},'appealEnd',${round.appealEnd}),
       as_of_block_hash
     FROM protocol.markets WHERE deployment_id='${DEPLOYMENT}' AND key='1'`,
  );
}

async function putState(w: Awaited<ReturnType<typeof world>>, id: number, state: string) {
  await w.sql(
    `UPDATE protocol.markets SET data=data||'{"state":"${state}"}' WHERE deployment_id='${DEPLOYMENT}' AND key='${id}'`,
  );
}

/** Round 0 restarts, so the dispute's current round is round 1. */
async function putNextRound(
  w: Awaited<ReturnType<typeof world>>,
  marketId: number,
  round: { revealEnd: number; appealEnd: number },
) {
  await w.sql(
    `UPDATE protocol.rounds SET data=data||'{"settled":true,"restarted":true}' WHERE deployment_id='${DEPLOYMENT}' AND key='${marketId}:0'`,
  );
  await w.sql(
    `INSERT INTO protocol.rounds(deployment_id,key,data,as_of_block_hash)
     SELECT deployment_id,'${marketId}:1',
       data||'{"round":1,"settled":false,"restarted":false,"revealEnd":${round.revealEnd},"appealEnd":${round.appealEnd}}',
       as_of_block_hash
     FROM protocol.rounds WHERE deployment_id='${DEPLOYMENT}' AND key='${marketId}:0'`,
  );
  await w.sql(
    `UPDATE protocol.disputes SET data=data||'{"currentRound":1}' WHERE deployment_id='${DEPLOYMENT}' AND key='${marketId}'`,
  );
}

test("keeper_overdue opens each due transition only after more than 600 chain seconds", async () => {
  const w = await world();
  try {
    const T = CURSOR_TIMESTAMP;
    const quiet = T - KEEPER_OVERDUE_SECONDS;
    const late = quiet - 1;
    // Market 1 stays OPEN and on time. The others are one second either side of the threshold.
    await putKeeperMarket(w, 1, { state: "OPEN", hardDeadline: T + 10_000 });
    await putKeeperMarket(w, 2, { state: "PENDING", openAt: quiet });
    await putKeeperMarket(w, 3, { state: "PENDING", openAt: late });
    await putKeeperMarket(w, 4, { state: "PROPOSED" });
    await putProposal(w, 4, quiet);
    await putKeeperMarket(w, 5, { state: "PROPOSED" });
    await putProposal(w, 5, late);
    await putKeeperMarket(w, 6, { state: "OPEN", hardDeadline: quiet });
    await putKeeperMarket(w, 7, { state: "OPEN", hardDeadline: late });
    await putKeeperMarket(w, 8, { state: "DISPUTED" });
    await putDisputeRound(w, 8, { settled: false, restarted: false, revealEnd: quiet, appealEnd: T + 10 });
    await putKeeperMarket(w, 9, { state: "DISPUTED" });
    await putDisputeRound(w, 9, { settled: false, restarted: false, revealEnd: late, appealEnd: T + 10 });
    await putKeeperMarket(w, 10, { state: "DISPUTED" });
    await putDisputeRound(w, 10, { settled: true, restarted: false, revealEnd: late, appealEnd: quiet });
    await putKeeperMarket(w, 11, { state: "DISPUTED" });
    await putDisputeRound(w, 11, { settled: true, restarted: false, revealEnd: late, appealEnd: late });
    await putKeeperMarket(w, 12, { state: "FINAL", hardDeadline: late, openAt: late });
    await putKeeperMarket(w, 13, { state: "CANCELLED", hardDeadline: late, openAt: late });
    await w.run();
    await w.run();
    const open = await w.alerts("keeper_overdue");
    assert.deepEqual(
      open.map((a) => [a.subject, a.reason, a.state, a.family, a.overdueSeconds]).sort(),
      [
        ["market:11", "FINALIZE_DISPUTE", "OPEN", "keeper_overdue", "601"],
        ["market:3", "OPEN_OVERDUE", "OPEN", "keeper_overdue", "601"],
        ["market:5", "FINALIZE_UNCHALLENGED", "OPEN", "keeper_overdue", "601"],
        ["market:7", "FINALIZE_TIMEOUT", "OPEN", "keeper_overdue", "601"],
        ["market:9", "SETTLE_ROUND", "OPEN", "keeper_overdue", "601"],
      ],
    );
    // Each market moves on: opened, finalized, timed out, a round that restarted, a dispute that ended.
    await putState(w, 3, "OPEN");
    await putState(w, 5, "FINAL");
    await putState(w, 7, "FINAL");
    await putNextRound(w, 9, { revealEnd: T + 10, appealEnd: T + 20 });
    await w.sql(`UPDATE protocol.disputes SET data=data||'{"settled":true}' WHERE deployment_id='${DEPLOYMENT}' AND key='11'`);
    await putState(w, 11, "FINAL");
    await w.run();
    assert.deepEqual(
      (await w.alerts("keeper_overdue")).filter((a) => a.state !== "OPEN").map((a) => [a.subject, a.state]).sort(),
      ["market:11", "market:3", "market:5", "market:7", "market:9"].map((subject) => [subject, "CLEARED"]),
    );
  } finally {
    await w.close();
  }
});

test("keeper_overdue prefers finalizeTimeout and does not open a challenged PENDING market", async () => {
  const w = await world();
  try {
    const T = CURSOR_TIMESTAMP;
    const late = T - KEEPER_OVERDUE_SECONDS - 1;
    // Past both openAt and hardDeadline: the keeper times the market out first.
    await putKeeperMarket(w, 1, {
      state: "PENDING",
      openAt: late,
      hardDeadline: late,
    });
    // Challenged PENDING is a dispute, not an open, even when openAt is long past.
    await putKeeperMarket(w, 2, {
      state: "PENDING",
      openAt: late,
      creationChallenged: true,
    });
    await putDisputeRound(w, 2, {
      settled: false,
      restarted: false,
      revealEnd: T + 10,
      appealEnd: T + 20,
    });
    await w.run();
    await w.run();
    assert.deepEqual(
      (await w.alerts("keeper_overdue")).map((a) => [a.subject, a.reason, a.state]),
      [["market:1", "FINALIZE_TIMEOUT", "OPEN"]],
    );
  } finally {
    await w.close();
  }
});

test("keeper_overdue follows a creation challenge through a restarted round to its end", async () => {
  const w = await world();
  try {
    const T = CURSOR_TIMESTAMP;
    const late = T - KEEPER_OVERDUE_SECONDS - 1;
    const seen = async () => (await w.alerts("keeper_overdue")).map((a) => [a.reason, a.state]);
    await putKeeperMarket(w, 1, { state: "PENDING", openAt: late, creationChallenged: true });
    await putDisputeRound(w, 1, { settled: false, restarted: false, revealEnd: late, appealEnd: T + 10 });
    await w.run();
    const expected = [["SETTLE_ROUND", "OPEN"]];
    assert.deepEqual(await seen(), expected);
    // The current round decides: round 0 stays long past, and round 1 is on time.
    await putNextRound(w, 1, { revealEnd: T + 10, appealEnd: T + 20 });
    await w.run();
    expected.push(["SETTLE_ROUND", "CLEARED"]);
    assert.deepEqual(await seen(), expected);
    await w.sql(
      `UPDATE protocol.rounds SET data=data||'{"settled":true,"revealEnd":${late},"appealEnd":${late}}' WHERE deployment_id='${DEPLOYMENT}' AND key='1:1'`,
    );
    await w.run();
    expected.push(["FINALIZE_DISPUTE", "OPEN"]);
    assert.deepEqual(await seen(), expected);
    // The challenge is rejected: the dispute ends and the market opens.
    await w.sql(`UPDATE protocol.disputes SET data=data||'{"settled":true}' WHERE deployment_id='${DEPLOYMENT}' AND key='1'`);
    await putKeeperMarket(w, 1, { state: "OPEN", openAt: late });
    await w.run();
    expected.push(["FINALIZE_DISPUTE", "CLEARED"]);
    assert.deepEqual(await seen(), expected);
  } finally {
    await w.close();
  }
});

test("keeper_overdue clears when the market moves on, and a gated cursor neither opens nor clears", async () => {
  const w = await world();
  try {
    const late = CURSOR_TIMESTAMP - KEEPER_OVERDUE_SECONDS - 1;
    await putKeeperMarket(w, 1, { state: "PENDING", openAt: late });
    await w.run();
    assert.deepEqual(
      (await w.alerts("keeper_overdue")).map((a) => [a.subject, a.reason, a.state]),
      [["market:1", "OPEN_OVERDUE", "OPEN"]],
    );
    await putKeeperMarket(w, 1, { state: "OPEN", openAt: late });
    await w.run();
    assert.deepEqual(states(await w.alerts("keeper_overdue")), ["OPEN", "CLEARED"]);

    await putKeeperMarket(w, 1, { state: "PENDING", openAt: late });
    await w.run();
    assert.deepEqual(states(await w.alerts("keeper_overdue")), ["OPEN", "CLEARED", "OPEN"]);
    await w.sql("UPDATE chain.cursors SET gate_reason='REORG_IN_PROGRESS'");
    await putKeeperMarket(w, 1, { state: "FINAL", openAt: late });
    await w.run();
    await w.run();
    assert.deepEqual(states(await w.alerts("keeper_overdue")), ["OPEN", "CLEARED", "OPEN"]);

    await w.sql("UPDATE chain.cursors SET gate_reason=NULL");
    await w.sql("DELETE FROM chain.cursors WHERE deployment_id=$1", [DEPLOYMENT]);
    await w.run();
    assert.deepEqual(states(await w.alerts("keeper_overdue")), ["OPEN", "CLEARED", "OPEN"]);
  } finally {
    await w.close();
  }
});
