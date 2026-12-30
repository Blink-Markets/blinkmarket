import { test } from "node:test";
import assert from "node:assert/strict";
import { postgresJobQueue } from "../packages/adapters/src/job-queue.js";
import {
  schedulePeriodic,
  startWorker,
} from "../packages/application/src/worker-runtime.js";
import { JobError } from "../packages/domain/src/jobs.js";
import type { JobQueue, LeasedJob } from "../packages/ports/src/index.js";
import { createService } from "../packages/runtime/src/index.js";
import { workerConfig } from "../apps/worker/src/config.js";
import { migratedPglite } from "./helpers/serial-pglite-pool.js";

test("the worker is disabled by default and enabling it needs its own database login", () => {
  assert.deepEqual(workerConfig({}), { enabled: false, databaseUrl: null, port: 3002 });
  assert.deepEqual(workerConfig({ WORKER_ENABLED: "false" }), {
    enabled: false,
    databaseUrl: null,
    port: 3002,
  });
  assert.throws(
    () => workerConfig({ WORKER_ENABLED: "true" }),
    /WORKER_CONFIGURATION_REQUIRED/,
  );
  assert.throws(
    () => workerConfig({ WORKER_ENABLED: "yes" }),
    /INVALID_WORKER_ENABLED/,
  );
  assert.deepEqual(
    workerConfig({
      WORKER_ENABLED: "true",
      WORKER_DATABASE_URL: " postgresql://blink_worker@db/blink ",
    }),
    { enabled: true, databaseUrl: "postgresql://blink_worker@db/blink", port: 3002 },
  );
});

test("the worker listens on WORKER_PORT, and refuses a value that is no port", () => {
  assert.equal(workerConfig({ WORKER_PORT: "41234" }).port, 41234);
  assert.equal(workerConfig({ WORKER_PORT: "65535" }).port, 65535);
  for (const value of ["", "0", "-1", "65536", "3002.5", "worker"])
    assert.throws(() => workerConfig({ WORKER_PORT: value }), /INVALID_WORKER_PORT/, value);
});

test("a service is not ready unless it says so", async () => {
  const idle = createService("worker");
  const running = createService("worker", "m3-jobs", () => true);
  try {
    assert.equal((await idle.inject("/health/ready")).statusCode, 503);
    assert.equal((await idle.inject("/health/live")).statusCode, 200);
    assert.equal((await running.inject("/health/ready")).statusCode, 200);
  } finally {
    await Promise.all([idle.close(), running.close()]);
  }
});

async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("TIMEOUT_WAITING_FOR_CONDITION");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const timing = { pollIntervalMs: 5, leaseMs: 60_000, heartbeatMs: 10 };

async function withDb(
  run: (
    s: Awaited<ReturnType<typeof migratedPglite>>,
    queue: JobQueue,
  ) => Promise<void>,
) {
  const s = await migratedPglite();
  try {
    await run(s, postgresJobQueue(s.pool));
  } finally {
    await s.db.close();
  }
}

const jobState = async (
  s: Awaited<ReturnType<typeof migratedPglite>>,
  jobId: string,
) =>
  (
    await s.pool.query(
      "SELECT state, attempt, last_error_code FROM operations.jobs WHERE id=$1",
      [jobId],
    )
  ).rows[0];

function scriptedQueue(
  job: LeasedJob,
  heartbeat: () => Promise<boolean>,
  calls: string[],
): JobQueue {
  let leased = false;
  return {
    enqueue: async () => {
      throw new Error("unused");
    },
    lease: async () => {
      calls.push("lease");
      if (leased) return null;
      leased = true;
      return job;
    },
    heartbeat: async () => {
      calls.push("heartbeat");
      return heartbeat();
    },
    complete: async () => {
      calls.push("complete");
      return true;
    },
    fail: async () => {
      calls.push("fail");
      return "RETRY";
    },
    stats: async () => ({ queued: 0, leased: 0, dead: 0 }),
  };
}

const leasedJob: LeasedJob = {
  id: "00000000-0000-4000-8000-000000000001",
  type: "forecast.schedule",
  payload: {},
  attempt: 1,
  maxAttempts: 3,
  leaseToken: "1",
  workerId: "w",
};

test("a failed heartbeat aborts the handler and nothing is acknowledged", async () => {
  for (const heartbeat of [
    async () => false,
    async (): Promise<boolean> => {
      throw new Error("DATABASE_DOWN");
    },
  ]) {
    const calls: string[] = [];
    const errors: string[] = [];
    let aborted = false;
    const worker = startWorker({
      queue: scriptedQueue(leasedJob, heartbeat, calls),
      handlers: {
        "forecast.schedule": ({ signal }) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                // A handler that surfaces the abort as an error is not failed either.
                reject(new Error("ABORTED"));
              },
              { once: true },
            );
          }),
      },
      workerId: "w",
      ...timing,
      onError: (code) => errors.push(code),
    });
    await eventually(() => aborted);
    await eventually(() => errors.length > 0);
    await worker.stop();
    assert.ok(calls.includes("heartbeat"));
    assert.ok(!calls.includes("complete"));
    assert.ok(!calls.includes("fail"));
    assert.deepEqual(errors, ["LEASE_LOST"]);
    assert.equal(worker.running(), false);
  }
});

test("an acknowledgement waits for a heartbeat still in flight and obeys its result", async () => {
  for (const heartbeat of ["false", "rejects", "true"] as const) {
    for (const handler of ["succeeds", "throws"] as const) {
      const calls: string[] = [];
      const errors: string[] = [];
      let settleHeartbeat!: () => void;
      const pending = new Promise<boolean>((resolve, reject) => {
        settleHeartbeat = () =>
          heartbeat === "rejects"
            ? reject(new Error("DATABASE_DOWN"))
            : resolve(heartbeat === "true");
      });
      let heartbeatStarted = false;
      let finishHandler!: () => void;
      const handlerGate = new Promise<void>((resolve) => {
        finishHandler = resolve;
      });
      const worker = startWorker({
        queue: scriptedQueue(
          leasedJob,
          () => {
            heartbeatStarted = true;
            return pending;
          },
          calls,
        ),
        handlers: {
          "forecast.schedule": async () => {
            await handlerGate;
            if (handler === "throws") throw new Error("boom");
          },
        },
        workerId: "w",
        ...timing,
        onError: (code) => errors.push(code),
      });
      const acknowledgements = () =>
        calls.filter((call) => call === "complete" || call === "fail");
      await eventually(() => heartbeatStarted);
      finishHandler();
      // The handler is done but its heartbeat is not: nothing may be acknowledged yet.
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(acknowledgements(), [], `${heartbeat}/${handler}`);
      settleHeartbeat();
      if (heartbeat === "true")
        await eventually(() => acknowledgements().length > 0);
      else await eventually(() => errors.includes("LEASE_LOST"));
      await worker.stop();
      assert.deepEqual(
        acknowledgements(),
        heartbeat === "true"
          ? [handler === "succeeds" ? "complete" : "fail"]
          : [],
        `${heartbeat}/${handler}`,
      );
      if (heartbeat !== "true") assert.deepEqual(errors, ["LEASE_LOST"]);
    }
  }
});

test("a heartbeat that never settles is a lost lease after one lease period", async () => {
  const calls: string[] = [];
  const errors: string[] = [];
  let heartbeatStarted = false;
  let finishHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => {
    finishHandler = resolve;
  });
  const worker = startWorker({
    queue: scriptedQueue(
      leasedJob,
      () => {
        heartbeatStarted = true;
        return new Promise<boolean>(() => {});
      },
      calls,
    ),
    handlers: { "forecast.schedule": () => handlerGate },
    workerId: "w",
    ...timing,
    leaseMs: 60,
    onError: (code) => errors.push(code),
  });
  await eventually(() => heartbeatStarted);
  finishHandler();
  await eventually(() => errors.includes("LEASE_LOST"));
  await worker.stop();
  assert.deepEqual(
    calls.filter((call) => call === "complete" || call === "fail"),
    [],
  );
});

test("a successful handler heartbeats while it runs and then completes the job", () =>
  withDb(async (s, queue) => {
    const { jobId } = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "ok",
      payload: { n: 1 },
    });
    let beats = 0;
    let seenPayload: unknown;
    const worker = startWorker({
      queue: {
        ...queue,
        heartbeat: async (job, leaseMs) => {
          beats += 1;
          return queue.heartbeat(job, leaseMs);
        },
      },
      handlers: {
        "forecast.schedule": async ({ job, signal }) => {
          seenPayload = job.payload;
          await new Promise((resolve) => setTimeout(resolve, 80));
          assert.equal(signal.aborted, false);
        },
      },
      workerId: "w",
      ...timing,
    });
    await eventually(
      async () => (await jobState(s, jobId)).state === "SUCCEEDED",
    );
    await worker.stop();
    assert.deepEqual(seenPayload, { n: 1 });
    assert.ok(beats >= 1, "heartbeat ran during the handler");
  }));

test("a non-retryable JobError dead-letters the job", () =>
  withDb(async (s, queue) => {
    const { jobId } = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "dead",
      payload: {},
    });
    const errors: string[] = [];
    const worker = startWorker({
      queue,
      handlers: {
        "forecast.schedule": async () => {
          throw new JobError("SOURCE_REJECTED", false);
        },
      },
      workerId: "w",
      ...timing,
      onError: (code) => errors.push(code),
    });
    await eventually(async () => (await jobState(s, jobId)).state === "DEAD");
    await worker.stop();
    assert.deepEqual(await jobState(s, jobId), {
      state: "DEAD",
      attempt: 1,
      last_error_code: "SOURCE_REJECTED",
    });
    assert.deepEqual(errors, ["SOURCE_REJECTED"]);
  }));

test("any other error is retried as INTERNAL_ERROR", () =>
  withDb(async (s, queue) => {
    const { jobId } = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "boom",
      payload: {},
    });
    const worker = startWorker({
      queue,
      handlers: {
        "forecast.schedule": async () => {
          throw new Error("secret detail must not leak");
        },
      },
      workerId: "w",
      ...timing,
    });
    await eventually(
      async () =>
        (await jobState(s, jobId)).last_error_code === "INTERNAL_ERROR",
    );
    await worker.stop();
    assert.deepEqual(await jobState(s, jobId), {
      state: "QUEUED",
      attempt: 1,
      last_error_code: "INTERNAL_ERROR",
    });
  }));

test("only job types with a handler are leased, and an empty map never polls", async () => {
  const calls: string[] = [];
  const idle = startWorker({
    queue: scriptedQueue(leasedJob, async () => true, calls),
    handlers: {},
    workerId: "w",
    ...timing,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await idle.stop();
  assert.deepEqual(calls, []);

  await withDb(async (s, queue) => {
    const other = await queue.enqueue({
      type: "evaluation.score",
      dedupeKey: "not-mine",
      payload: {},
    });
    const mine = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "mine",
      payload: {},
    });
    const worker = startWorker({
      queue,
      handlers: { "forecast.schedule": async () => {} },
      workerId: "w",
      ...timing,
    });
    await eventually(
      async () => (await jobState(s, mine.jobId)).state === "SUCCEEDED",
    );
    await worker.stop();
    assert.equal((await jobState(s, other.jobId)).state, "QUEUED");
  });
});

test("stop() lets the current job finish and claims nothing new", () =>
  withDb(async (s, queue) => {
    const first = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "first",
      payload: {},
      runAt: new Date(Date.now() - 2000),
    });
    const second = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "second",
      payload: {},
      runAt: new Date(Date.now() - 1000),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const worker = startWorker({
      queue,
      handlers: {
        "forecast.schedule": async () => {
          started = true;
          await gate;
        },
      },
      workerId: "w",
      ...timing,
    });
    await eventually(() => started);
    const stopped = worker.stop();
    assert.equal(worker.running(), true);
    release();
    await stopped;
    assert.equal(worker.running(), false);
    assert.equal((await jobState(s, first.jobId)).state, "SUCCEEDED");
    assert.equal((await jobState(s, second.jobId)).state, "QUEUED");
  }));

test("aborting the worker's own signal cancels the running handler", () =>
  withDb(async (s, queue) => {
    const { jobId } = await queue.enqueue({
      type: "forecast.schedule",
      dedupeKey: "shutdown",
      payload: {},
    });
    const shutdown = new AbortController();
    let handlerAborted = false;
    let started = false;
    const worker = startWorker({
      queue,
      handlers: {
        "forecast.schedule": ({ signal }) =>
          new Promise<void>((_resolve, reject) => {
            started = true;
            signal.addEventListener(
              "abort",
              () => {
                handlerAborted = true;
                reject(new JobError("SHUTDOWN", true));
              },
              { once: true },
            );
          }),
      },
      workerId: "w",
      signal: shutdown.signal,
      ...timing,
    });
    await eventually(() => started);
    shutdown.abort();
    await eventually(() => !worker.running());
    assert.equal(handlerAborted, true);
    assert.deepEqual(await jobState(s, jobId), {
      state: "QUEUED",
      attempt: 1,
      last_error_code: "SHUTDOWN",
    });
  }));

test("schedulePeriodic enqueues one job per time bucket", () =>
  withDb(async (s, queue) => {
    const start = new Date(1_700_000_000_000);
    const payload = { scope: "all" };
    await schedulePeriodic(queue, "operations.prune", 60_000, payload, start);
    await schedulePeriodic(
      queue,
      "operations.prune",
      60_000,
      payload,
      new Date(start.getTime() + 30_000),
    );
    assert.deepEqual(await queue.stats(), { queued: 1, leased: 0, dead: 0 });
    await schedulePeriodic(
      queue,
      "operations.prune",
      60_000,
      payload,
      new Date(start.getTime() + 45_000),
    );
    assert.deepEqual(await queue.stats(), { queued: 2, leased: 0, dead: 0 });
    const keys = (
      await s.pool.query(
        "SELECT dedupe_key FROM operations.jobs ORDER BY dedupe_key",
      )
    ).rows.map((r) => r.dedupe_key);
    assert.deepEqual(keys, [
      `operations.prune:{"scope":"all"}:28333333`,
      `operations.prune:{"scope":"all"}:28333334`,
    ]);
  }));
