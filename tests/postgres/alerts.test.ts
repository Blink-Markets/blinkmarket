import {
  protocolManifest,
  seedReadMarket,
  seedReadMaker,
  seedProtocolDeployment,
} from "../helpers/protocol-index.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchOutbox } from "../../packages/adapters/src/outbox-dispatcher.js";
import { postgresJobQueue } from "../../packages/adapters/src/job-queue.js";
import { postgresAlertEvaluateStore } from "../../packages/adapters/src/alert-evaluate-store.js";
import { httpRpcProbe } from "../../packages/adapters/src/rpc-probe.js";
import { fileAlertSink } from "../../packages/adapters/src/alert-sinks.js";
import { createAlertDeliveryHandler } from "../../packages/application/src/alerts.js";
import { createAlertEvaluateHandler } from "../../packages/application/src/alert-evaluate.js";
import { withDatabase } from "../helpers/postgres-database.js";

// Fixed business time (epoch 1_000_000 s) keeps the drill deterministic.
const NOW = 1_000_000;
const sign = (alert: Record<string, unknown>) =>
  `${alert.type}|${alert.state ?? ""}|${alert.subject ?? ""}`;

test(
  "local alert drill: every alert family fires from its real condition, is delivered once, and CLEARED on recovery",
  { timeout: 90_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "blink-alert-drill-"));
    let rpcServer: Server | undefined;
    try {
      await withDatabase(async ({ owner, pool }) => {
        // A connection that assumes the blink_worker role, so only the worker's grants apply.
        const worker = pool("blink_worker", 3);
        await owner.query(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT to_timestamp(${NOW}) $$;
          INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
          VALUES('drill',10,decode(repeat('55',32),'hex'),${NOW},10,to_timestamp(${NOW}));`);
        await seedReadMarket(owner, "drill", 1, {
          specHash: "0x" + "22".repeat(32),
          specUri: "fixture",
          closeAt: 999000,
          proposalDeadline: 1000030,
          hardDeadline: 1000045,
          maxPairs: "100",
          maxTakerShares: "100",
        });
        await seedReadMaker(owner, "drill", { freeMicros: "0", epoch: "0" });
        const queue = postgresJobQueue(worker);
        const path = join(directory, "alerts.jsonl");
        const deliver = createAlertDeliveryHandler(fileAlertSink(path));

        // The RPC is a closed local port until the drill "restores" it.
        const closed = createServer();
        closed.listen(0, "127.0.0.1");
        await once(closed, "listening");
        const rpcPort = (closed.address() as { port: number }).port;
        closed.close();
        await once(closed, "close");
        let target = httpRpcProbe(`http://127.0.0.1:${rpcPort}`);
        const evaluate = createAlertEvaluateHandler({
          store: postgresAlertEvaluateStore(worker),
          rpc: { probe: (signal) => target.probe(signal) },
          policy: { reAlertMs: 60 * 60_000, rpcFailures: 3 },
          deploymentIds: ["drill"],
        });
        const signal = new AbortController().signal;
        const tick = async () => {
          await queue.enqueue({
            type: "alert.evaluate",
            dedupeKey: randomUUID(),
            payload: {},
          });
          const job = await queue.lease("drill", ["alert.evaluate"], 60_000);
          assert.ok(job);
          await evaluate({ job, signal });
          assert.equal(await queue.complete(job), true);
        };
        const flush = async () => {
          await dispatchOutbox(worker, {});
          for (;;) {
            const job = await queue.lease("drill", ["alert.deliver"], 60_000);
            if (!job) break;
            await deliver({ job, signal });
            assert.equal(await queue.complete(job), true);
          }
        };
        const delivered = async () =>
          (await readFile(path, "utf8").catch(() => ""))
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>);

        // Real conditions, written the way the system would.
        await owner.query(`
          UPDATE protocol.markets SET data=data||jsonb_build_object('paused',true) WHERE key::numeric=1;
          UPDATE protocol.makers SET data=data||jsonb_build_object('globalPaused',true);
          UPDATE chain.cursors SET synced_at=to_timestamp(${NOW - 1000});
          INSERT INTO operations.jobs(id,type,dedupe_key,payload,state) VALUES('00000000-0000-4000-8000-000000000003','evaluation.score','drill-dead','{"private":"private-fixture"}','DEAD');
          UPDATE operations.jobs SET finished_at=to_timestamp(${NOW - 30}) WHERE state='DEAD';`);
        // The RPC streak: two failures are not an incident yet.
        await tick();
        await tick();
        await flush();
        assert.equal(
          (await delivered()).filter((a) => a.type === "alert.rpc").length,
          0,
        );
        await tick();
        await flush();
        const opened = await delivered();
        assert.deepEqual(opened.map(sign).sort(), [
          "alert.indexer_lag|OPEN|indexer",
          "alert.jobs_dead|OPEN|jobs",
          "alert.pause|OPEN|global",
          "alert.pause|OPEN|market:1",
          "alert.rpc|OPEN|rpc",
        ]);
        const rpcAlert = opened.find((a) => a.type === "alert.rpc")!;
        assert.equal(rpcAlert.reason, "RPC_UNREACHABLE");
        assert.equal(rpcAlert.failures, "3");
        assert.equal(
          new Set((await delivered()).map((a) => a.dedupeKey)).size,
          5,
        );
        // Every alert.* row came from a real producer: no injected fixtures.
        assert.equal(
          (
            await owner.query(
              `SELECT count(*)::int AS n FROM operations.outbox WHERE event_type LIKE 'alert.%'
               AND aggregate_id NOT LIKE '["alert",%'`,
            )
          ).rows[0].n,
          0,
        );
        // More ticks while everything stays broken add nothing.
        await tick();
        await flush();
        assert.equal((await delivered()).length, 5);

        // Recovery: each condition ends and is reported once as CLEARED.
        rpcServer = createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const { id, method } = JSON.parse(body);
            response.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: method === "eth_chainId" ? "0x14a34" : "0x10",
              }),
            );
          });
        });
        rpcServer.listen(0, "127.0.0.1");
        await once(rpcServer, "listening");
        target = httpRpcProbe(
          `http://127.0.0.1:${(rpcServer.address() as { port: number }).port}`,
        );
        await owner.query(`
          UPDATE protocol.markets SET data=data||jsonb_build_object('paused',false);
          UPDATE protocol.makers SET data=data||jsonb_build_object('globalPaused',false);
          UPDATE chain.cursors SET synced_at=to_timestamp(${NOW});
          UPDATE operations.jobs SET state='SUCCEEDED',finished_at=to_timestamp(${NOW}) WHERE state='DEAD';`);
        await tick();
        await tick();
        await flush();
        const all = await delivered();
        assert.deepEqual(all.slice(5).map(sign).sort(), [
          "alert.indexer_lag|CLEARED|indexer",
          "alert.jobs_dead|CLEARED|jobs",
          "alert.pause|CLEARED|global",
          "alert.pause|CLEARED|market:1",
          "alert.rpc|CLEARED|rpc",
        ]);

        // Delivery history cannot be replayed into duplicate deliveries.
        await owner.query("UPDATE operations.outbox SET dispatched_at=NULL");
        await dispatchOutbox(worker, {});
        assert.equal(
          await queue.lease("drill", ["alert.deliver"], 60_000),
          null,
        );
        assert.equal(all.length, 10);
        assert.equal(JSON.stringify(all).includes("private"), false);
      });
    } finally {
      rpcServer?.closeAllConnections();
      rpcServer?.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

const RACE_SETUP = `INSERT INTO operations.jobs(id,type,dedupe_key,payload,state,finished_at)
  VALUES('00000000-0000-4000-8000-000000000009','evaluation.score','race-dead','{}','DEAD',now());`;
const evaluator = (
  worker: Parameters<typeof postgresAlertEvaluateStore>[0],
  options: Parameters<typeof postgresAlertEvaluateStore>[1] = {},
  onSkip?: (code: string) => void,
) =>
  createAlertEvaluateHandler({
    store: postgresAlertEvaluateStore(worker, options),
    rpc: null,
    policy: { reAlertMs: 60 * 60_000, rpcFailures: 3 },
    deploymentIds: ["race"],
    ...(onSkip ? { onSkip } : {}),
  });
const run = (handler: ReturnType<typeof evaluator>) =>
  handler({ job: {} as never, signal: new AbortController().signal });
const raceAlerts = async (owner: {
  query: (sql: string) => Promise<{ rows: unknown[] }>;
}) =>
  (
    await owner.query(
      `SELECT event_type,payload->>'state' AS state FROM operations.outbox WHERE event_type LIKE 'alert.%' ORDER BY event_type`,
    )
  ).rows;
// jobs_dead (global) and the missing cursor of the deployment: one OPEN each.
const RACE_EXPECTED = [
  { event_type: "alert.indexer_lag", state: "OPEN" },
  { event_type: "alert.jobs_dead", state: "OPEN" },
];

test(
  "concurrent alert.evaluate runs emit one OPEN per episode: the per-scope lock alone, and the job lock",
  { timeout: 60_000 },
  async () => {
    await withDatabase(async ({ owner, pool }) => {
      const worker = pool("blink_worker", 12);
      await seedProtocolDeployment(owner, "race");
      await owner.query(RACE_SETUP);
      // Without the job lock, four evaluators race on the transaction lock.
      const racing = () => evaluator(worker, { jobLock: false });
      await Promise.all([
        run(racing()),
        run(racing()),
        run(racing()),
        run(racing()),
      ]);
      assert.deepEqual(await raceAlerts(owner), RACE_EXPECTED);
    });
    await withDatabase(async ({ owner, pool }) => {
      const worker = pool("blink_worker", 12);
      await seedProtocolDeployment(owner, "race");
      await owner.query(RACE_SETUP);
      const skipped: string[] = [];
      const guarded = () => evaluator(worker, {}, (code) => skipped.push(code));
      await Promise.all([
        run(guarded()),
        run(guarded()),
        run(guarded()),
        run(guarded()),
      ]);
      assert.deepEqual(await raceAlerts(owner), RACE_EXPECTED);
      assert.ok(skipped.length >= 1);
      assert.ok(
        skipped.every((code) => code === "ALERT_EVALUATE_SKIPPED_OVERLAP"),
      );
    });
  },
);

test(
  "a tick is skipped, not failed, while another evaluator holds the job lock",
  { timeout: 60_000 },
  async () => {
    await withDatabase(async ({ owner, pool }) => {
      const worker = pool("blink_worker", 4);
      await seedProtocolDeployment(owner, "race");
      await owner.query(RACE_SETUP);
      const skipped: string[] = [];
      const holder = await owner.connect();
      try {
        await holder.query(
          "SELECT pg_advisory_lock(hashtextextended('alert.evaluate:job',0))",
        );
        await run(evaluator(worker, {}, (code) => skipped.push(code)));
        assert.deepEqual(skipped, ["ALERT_EVALUATE_SKIPPED_OVERLAP"]);
        assert.deepEqual(await raceAlerts(owner), []);
      } finally {
        await holder.query(
          "SELECT pg_advisory_unlock(hashtextextended('alert.evaluate:job',0))",
        );
        holder.release();
      }
      await run(evaluator(worker, {}, (code) => skipped.push(code)));
      assert.deepEqual(await raceAlerts(owner), RACE_EXPECTED);
      assert.equal(skipped.length, 1);
    });
  },
);

test(
  "fees_undistributed runs under the worker role: informational, opens after a day, clears on distribution",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "blink-fees-alert-"));
    try {
      await withDatabase(async ({ owner, pool }) => {
        // Only the blink_worker grants apply; business time is fixed so the one-day rule is exact.
        const worker = pool("blink_worker", 3);
        await owner.query(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT to_timestamp(${NOW}) $$;
          INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
          VALUES('fees',10,decode(repeat('55',32),'hex'),${NOW},10,to_timestamp(${NOW}));`);
        await seedReadMarket(owner, "fees", 1, {
          specHash: "0x" + "22".repeat(32),
          specUri: "fixture",
          closeAt: 900000,
          proposalDeadline: 950000,
          hardDeadline: 960000,
          maxPairs: "100",
          maxTakerShares: "100",
        });
        // Finalized ten minutes short of a day ago.
        await owner.query(`
          INSERT INTO chain.blocks(deployment_id,number,hash,parent_hash,timestamp,canonical)
            VALUES('fees',5,decode(repeat('56',32),'hex'),decode(repeat('44',32),'hex'),${NOW - 86_400 + 600},true);
          INSERT INTO protocol.events(deployment_id,block_hash,block_number,tx_hash,tx_index,log_index,emitter,contract,name,args,canonical)
            VALUES('fees',decode(repeat('56',32),'hex'),5,decode(repeat('66',32),'hex'),0,0,
              decode(repeat('77',20),'hex'),'MARKETS','MarketFinalized','{"marketId":"1","outcome":"YES"}',true);
          UPDATE protocol.markets SET data=data||jsonb_build_object('state','FINAL','feePoolMicros','4000')
            WHERE deployment_id='fees' AND key::numeric=1;`);
        const queue = postgresJobQueue(worker);
        const path = join(directory, "alerts.jsonl");
        const deliver = createAlertDeliveryHandler(fileAlertSink(path));
        const evaluate = createAlertEvaluateHandler({
          store: postgresAlertEvaluateStore(worker),
          rpc: null,
          policy: { reAlertMs: 60 * 60_000, rpcFailures: 3 },
          deploymentIds: ["fees"],
        });
        const signal = new AbortController().signal;
        const tick = async () => {
          await evaluate({ job: {} as never, signal });
          await dispatchOutbox(worker, {});
          for (;;) {
            const job = await queue.lease("fees", ["alert.deliver"], 60_000);
            if (!job) break;
            await deliver({ job, signal });
            assert.equal(await queue.complete(job), true);
          }
        };
        const delivered = async () =>
          (await readFile(path, "utf8").catch(() => ""))
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((alert) => alert.family === "fees_undistributed");

        await tick();
        assert.deepEqual(await delivered(), [], "not yet a day old");
        await owner.query(`UPDATE chain.blocks SET timestamp=${NOW - 86_400 - 60} WHERE deployment_id='fees'`);
        await tick();
        await tick();
        const opened = await delivered();
        assert.deepEqual(opened.map(sign), ["alert.fees_undistributed|OPEN|market:1"]);
        assert.equal(opened[0]!.severity, "info");
        assert.equal(opened[0]!.reason, "FEES_UNDISTRIBUTED");
        // Anyone distributes the fees: the episode clears, once.
        await owner.query(
          `UPDATE protocol.markets SET data=data||jsonb_build_object('feesDistributed',true,'feePoolMicros','0') WHERE deployment_id='fees'`,
        );
        await tick();
        await tick();
        assert.deepEqual((await delivered()).map(sign), [
          "alert.fees_undistributed|OPEN|market:1",
          "alert.fees_undistributed|CLEARED|market:1",
        ]);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

// One evaluate tick, then the file sink. `family` selects one episode family.
function workerEpisodeFile(worker: Pool, deploymentId: string, path: string, family: string) {
  const queue = postgresJobQueue(worker);
  const deliver = createAlertDeliveryHandler(fileAlertSink(path));
  const evaluate = createAlertEvaluateHandler({
    store: postgresAlertEvaluateStore(worker),
    rpc: null,
    policy: { reAlertMs: 60 * 60_000, rpcFailures: 3 },
    deploymentIds: [deploymentId],
  });
  const signal = new AbortController().signal;
  const tick = async () => {
    await evaluate({ job: {} as never, signal });
    await dispatchOutbox(worker, {});
    for (;;) {
      const job = await queue.lease(deploymentId, ["alert.deliver"], 60_000);
      if (!job) break;
      await deliver({ job, signal });
      assert.equal(await queue.complete(job), true);
    }
  };
  const delivered = async () =>
    (await readFile(path, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((alert) => alert.family === family);
  return { tick, delivered };
}

test(
  "deadline_far runs under the worker role at the class bound",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "blink-deadline-alert-"));
    try {
      await withDatabase(async ({ owner, pool }) => {
        const worker = pool("blink_worker", 3);
        const T = NOW;
        const bound = 2_592_000;
        await owner.query(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT to_timestamp(${NOW}) $$;
          INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
          VALUES('far',10,decode(repeat('55',32),'hex'),${T},10,to_timestamp(${NOW}));`);
        await seedReadMarket(owner, "far", 1, {
          specHash: "0x" + "22".repeat(32),
          specUri: "fixture",
          closeAt: 900000,
          proposalDeadline: 950000,
          hardDeadline: T + bound,
          class: "A",
          state: "OPEN",
          maxPairs: "100",
          maxTakerShares: "100",
        });
        const { tick, delivered } = workerEpisodeFile(
          worker,
          "far",
          join(directory, "alerts.jsonl"),
          "deadline_far",
        );
        await tick();
        assert.deepEqual(await delivered(), [], "remaining equal to the class A bound stays quiet");
        await owner.query(
          `UPDATE protocol.markets SET data=data||jsonb_build_object('hardDeadline',${T + bound + 1}) WHERE deployment_id='far' AND key='1'`,
        );
        await tick();
        await tick();
        const opened = await delivered();
        assert.deepEqual(opened.map(sign), ["alert.deadline_far|OPEN|market:1"]);
        assert.equal(opened[0]!.severity, undefined);
        assert.equal(opened[0]!.reason, "DEADLINE_FAR");
        assert.equal(opened[0]!.family, "deadline_far");
        await owner.query(
          `UPDATE protocol.markets SET data=data||jsonb_build_object('state','FINAL') WHERE deployment_id='far'`,
        );
        await tick();
        await tick();
        const cleared = await delivered();
        assert.deepEqual(cleared.map(sign), [
          "alert.deadline_far|OPEN|market:1",
          "alert.deadline_far|CLEARED|market:1",
        ]);
        assert.equal(cleared[1]!.severity, undefined);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "round_restarted_near_deadline runs under the worker role at the manifest window",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "blink-restart-alert-"));
    try {
      await withDatabase(async ({ owner, pool }) => {
        const worker = pool("blink_worker", 3);
        const T = NOW;
        const manifest = protocolManifest("near");
        manifest.params = {
          ...manifest.params,
          commitSeconds: 3600,
          revealSeconds: 3600,
          appealSeconds: 3600,
        };
        await seedProtocolDeployment(owner, "near", manifest);
        await owner.query(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT to_timestamp(${NOW}) $$;
          INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
          VALUES('near',10,decode(repeat('56',32),'hex'),${T},10,to_timestamp(${NOW}));`);
        await seedReadMarket(owner, "near", 1, {
          specHash: "0x" + "33".repeat(32),
          specUri: "fixture",
          closeAt: 900000,
          proposalDeadline: 950000,
          hardDeadline: T + 10801,
          class: "A",
          state: "OPEN",
          maxPairs: "100",
          maxTakerShares: "100",
        });
        const { rows } = await owner.query(
          `SELECT (manifest->'params'->>'commitSeconds')::int
                + (manifest->'params'->>'revealSeconds')::int
                + (manifest->'params'->>'appealSeconds')::int AS w
           FROM markets.protocol_deployments WHERE deployment_id='near'`,
        );
        assert.equal(Number(rows[0].w), 10800);
        // 10801 quiet, 10800 opens, 10799 opens. A restarted round on a FINAL market stays quiet.
        await owner.query(`
          INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
          SELECT deployment_id,'2',data||jsonb_build_object('marketId','2','hardDeadline',${T + 10800}),as_of_block_hash
          FROM protocol.markets WHERE deployment_id='near' AND key='1';
          INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
          SELECT deployment_id,'3',data||jsonb_build_object('marketId','3','hardDeadline',${T + 10799}),as_of_block_hash
          FROM protocol.markets WHERE deployment_id='near' AND key='1';
          INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash)
          SELECT deployment_id,'4',data||jsonb_build_object('marketId','4','state','FINAL','hardDeadline',${T + 10800}),as_of_block_hash
          FROM protocol.markets WHERE deployment_id='near' AND key='1';
          INSERT INTO protocol.disputes(deployment_id,key,data,as_of_block_hash)
          SELECT 'near',g::text,jsonb_build_object('disputeId',g::text,'marketId',g::text,'kind',CASE WHEN g=3 THEN 'CREATION' ELSE 'RESULT' END,'settled',false),m.as_of_block_hash
          FROM generate_series(1,4) g JOIN protocol.markets m ON m.deployment_id='near' AND m.key='1';
          INSERT INTO protocol.rounds(deployment_id,key,data,as_of_block_hash)
          SELECT 'near',g::text||':0',jsonb_build_object('disputeId',g::text,'round',0,'restarted',true),m.as_of_block_hash
          FROM generate_series(1,4) g JOIN protocol.markets m ON m.deployment_id='near' AND m.key='1';
        `);
        const { tick, delivered } = workerEpisodeFile(
          worker,
          "near",
          join(directory, "alerts.jsonl"),
          "round_restarted_near_deadline",
        );
        await tick();
        await tick();
        const opened = await delivered();
        assert.deepEqual(
          opened.map(sign).sort(),
          [
            "alert.round_restarted_near_deadline|OPEN|dispute:2",
            "alert.round_restarted_near_deadline|OPEN|dispute:3",
          ].sort(),
        );
        for (const alert of opened) {
          assert.equal(alert.severity, undefined);
          assert.equal(alert.reason, "ROUND_RESTARTED_NEAR_DEADLINE");
        }
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "keeper_overdue runs under the worker role and stays quiet at 600 chain seconds",
  { timeout: 60_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "blink-keeper-alert-"));
    try {
      await withDatabase(async ({ owner, pool }) => {
        const worker = pool("blink_worker", 3);
        const T = NOW;
        await owner.query(`CREATE OR REPLACE FUNCTION blink.now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT to_timestamp(${NOW}) $$;
          INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,synced_at)
          VALUES('keeper',10,decode(repeat('57',32),'hex'),${T},10,to_timestamp(${NOW}));`);
        await seedReadMarket(owner, "keeper", 1, {
          specHash: "0x" + "44".repeat(32),
          specUri: "fixture",
          state: "PENDING",
          openAt: T - 600,
          closeAt: T + 10_000,
          proposalDeadline: T + 20_000,
          hardDeadline: T + 30_000,
          class: "A",
          creationChallenged: false,
          maxPairs: "100",
          maxTakerShares: "100",
        });
        const { tick, delivered } = workerEpisodeFile(
          worker,
          "keeper",
          join(directory, "alerts.jsonl"),
          "keeper_overdue",
        );
        await tick();
        assert.deepEqual(await delivered(), [], "due for exactly 600 seconds stays quiet");
        await owner.query(
          `UPDATE protocol.markets SET data=data||jsonb_build_object('openAt',${T - 601}) WHERE deployment_id='keeper' AND key='1'`,
        );
        await tick();
        await tick();
        const opened = await delivered();
        assert.deepEqual(opened.map(sign), ["alert.keeper_overdue|OPEN|market:1"]);
        assert.equal(opened[0]!.reason, "OPEN_OVERDUE");
        assert.equal(opened[0]!.overdueSeconds, "601");
        assert.equal(opened[0]!.family, "keeper_overdue");
        await owner.query(
          `UPDATE protocol.markets SET data=data||jsonb_build_object('state','OPEN') WHERE deployment_id='keeper' AND key='1'`,
        );
        await tick();
        await tick();
        assert.deepEqual((await delivered()).map(sign), [
          "alert.keeper_overdue|OPEN|market:1",
          "alert.keeper_overdue|CLEARED|market:1",
        ]);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
