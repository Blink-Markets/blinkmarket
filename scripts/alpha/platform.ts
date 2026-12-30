import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { type PublicClient } from "viem";
import { signatureCheckLimits, transactionLookupLimits } from "../../apps/api/src/rate-limit.ts";
import { buildApi } from "../../apps/api/src/server.ts";
import {
  buildResearch,
  handlers as workerHandlers,
  outboxMapping,
  registerEvaluationHandler,
  scheduleEvaluation,
} from "../../apps/worker/src/handlers.ts";
import { startJobLoops } from "../../apps/worker/src/loops.ts";
import {
  dispatchOutbox,
  fileObjectStore,
  identityCrypto,
  loadProtocolDeployment,
  migratePostgres,
  postgresContentStore,
  postgresEvaluationStore,
  postgresForecastStore,
  postgresIdentityStore,
  postgresJobQueue,
  postgresMarketReadStore,
  postgresProtocolIndexStore,
  postgresProtocolReader,
  postgresRfqStore,
  postgresSuggestionStore,
  postgresTxTrackingStore,
  protocolLogReader,
  registerProtocolDeployment,
  txReceiptReader,
  txTrackingManifest,
  verifyProtocolDeployment,
  viemSignatureVerifier,
  viemTxLookup,
  deployProtocol,
  planProtocolDeployment,
} from "../../packages/adapters/src/index.ts";
import {
  createChainIndexer,
  createContentService,
  createForecastService,
  createIdentityService,
  createMarketReadService,
  createMetricsService,
  createRfqService,
  createSuggestionService,
  createTxTracker,
  createTxTrackingService,
  startChainIndexer,
} from "../../packages/application/src/index.ts";
import type { WindowSchedule } from "../../packages/domain/src/forecast-windows.ts";
import { assertNoRoleKeys } from "../../packages/runtime/src/index.ts";
import { collateralOf, presets, type ProtocolDeployment } from "../../packages/schemas/src/index.ts";
import { startAnvil, type Anvil } from "../../tests/helpers/anvil.ts";
import { createTestDatabase } from "../../tests/helpers/database.ts";
import { isReaperPlan, type ReaperMessage, type ReaperPlan } from "./reaper-messages.ts";

/**
 * The platform of the local alpha (P2 spec 2.1.3, P3 spec 2.1.2): what the platform consists of and
 * nothing else. Anvil (chain 84532), the alpha protocol generation registered in a database, and the
 * API, the indexer and the worker, none of them holding any key: `assertNoRoleKeys` is applied to the
 * environment of each one, whichever backend runs it. The agents that exercise the protocol are the
 * caller's: they hold Anvil's public test keys in their own processes and reach the platform only
 * through the public API, `@blink/client` and the contracts.
 *
 * Two backends. "postgres" is the real thing: a fresh PostgreSQL database with one ordinary login per
 * role, and the three services as separate processes with an explicit environment (never the
 * caller's). "pglite" runs the same services in this process over an in-memory PGlite database that
 * has every migration, as the Anvil suites do; it needs neither PostgreSQL nor a build, and it is the
 * backend the Anvil tests of the reference agents use.
 *
 * Time. The platform business clock is the database clock and the chain clock is Anvil's, and both
 * follow the wall clock: the alpha protocol periods (60 s windows) are short enough to wait out in
 * real time. A heartbeat mines one block per second so the chain head stays fresh for the indexer's
 * 30 second lag gate while Anvil would otherwise sit idle. The platform itself sets neither the clock
 * offset (`blink.test_clock_offset_seconds`, which the API and the worker refuse at startup) nor a
 * chain timestamp, and a scenario waits for chain time with `waitForChainTime`. The one exception a
 * caller may make is to jump the chain clock forward (`anvil.setNextTimestamp`), once, as
 * tests/alpha/web-live does to skip a market's creation window, or several times, as
 * tests/alpha/local-alpha.test.ts does for `openAt`, `closeAt` and the challenge end. The jumps add
 * up. After each one the index counts as stale until it holds a block of the new time, because the
 * lag gate compares the head's timestamp with the indexed block's (the age of a sync compares two
 * database times), so a caller waits for that before it uses the API. The database clock is never
 * moved, and forecast windows open and close on it. The chain stays ahead of that clock afterwards,
 * so a caller that compares a chain time with a database time has to allow for the jumps.
 *
 * Interruption. A process that ends without `stop` (signalled, killed, or a test runner's
 * process.exit) leaves no database, login, spec directory or service process of the postgres backend:
 * reaper.ts removes them once it is gone, and may still be doing so for a moment after the command
 * has returned. The Anvil node is stopped by tests/helpers/anvil.ts, which cannot do so for a
 * process killed with SIGKILL: the node and its state directory then stay.
 */

const repository = fileURLToPath(new URL("../..", import.meta.url));
const CHAIN_ID = 84532;
const DEPLOYMENT_ID = "local-alpha";
export const HEARTBEAT_MS = 1000;
const READY_TIMEOUT_MS = 90_000;
const LOG_LINES = 120;
const INDEXER_POLL_MS = 500;
const REAPER_READY_TIMEOUT_MS = 30_000;
const OUTBOX_DISPATCH_MS = 1000;
const SCHEDULE_MS = 15_000;
const TX_TRACKING_MS = 2000;
// ponytail: fixed worker port, one stack at a time; switch to an ephemeral port if P3 needs concurrent stacks.
const WORKER_PORT = 3002; // fixed in apps/worker/src/main.ts

/**
 * Runs every cleanup step in order, even after one fails, then reports all failures together. A
 * cleanup that silently fails would leave a chain process, database or login behind for the next run.
 */
export async function runCleanup(steps: readonly (readonly [string, () => Promise<unknown>])[]) {
  const failures: { step: string; error: unknown }[] = [];
  for (const [step, run] of steps)
    try {
      await run();
    } catch (error) {
      failures.push({ step, error });
    }
  if (failures.length)
    throw new AggregateError(
      failures.map((failure) => failure.error),
      "LOCAL_ALPHA_CLEANUP_FAILED: " + failures.map((failure) => failure.step).join(", "),
    );
}

export type PlatformName = "api" | "indexer" | "worker";
export interface PlatformProcess {
  /** The exact environment the process was started with. */
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number;
  /** The last lines the process printed (codes, never secrets), for diagnosing a failed run. */
  logs(): string[];
  exited(): boolean;
}

export interface Heartbeat {
  stop(): void;
  /** Resolves once no heartbeat block is being mined and none will be until `resume`. */
  pause(): Promise<void>;
  resume(): void;
}

/**
 * Mines one block per `HEARTBEAT_MS`. A test that turns automine off to hold a transaction
 * pending pauses it first, since `anvil_mine` also mines whatever sits in the pool.
 */
function startHeartbeat(anvil: Anvil): Heartbeat {
  let paused = false;
  let mining: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (!paused && !mining)
      mining = anvil
        .mine(1)
        .catch(() => undefined)
        .finally(() => {
          mining = undefined;
        });
  }, HEARTBEAT_MS);
  return {
    stop: () => clearInterval(timer),
    pause: async () => {
      paused = true;
      await mining;
    },
    resume: () => {
      paused = false;
    },
  };
}

/**
 * The window schedule that fits a PRE_CLOSE forecast window inside an alpha market: the window is
 * open for 80 s and closes 80 s before the market does. The worker plans windows per 30 s bucket, so
 * a long window leaves the submitting actor time even when the plan lands late.
 */
export const ALPHA_FORECAST_SCHEDULE = { preCloseLeadSeconds: 80, openSeconds: 80 } as const;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve, reject) => probe.close((e) => (e ? reject(e) : resolve())));
  return port;
}

async function assertPortFree(port: number, code: string) {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", resolve);
    });
  } catch {
    throw new Error(code + ": 127.0.0.1:" + port + " is taken");
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

/** Polls `read` until it returns a value; the failure names what was awaited. */
export async function waitFor<T>(
  what: string,
  read: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 60_000,
  everyMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await read();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(
        "ALPHA_TIMEOUT: " + what + (last instanceof Error ? " (last error: " + last.message + ")" : ""),
      );
    await delay(everyMs);
  }
}

function startProcess(
  name: PlatformName,
  entry: string,
  env: Record<string, string>,
  onExit: (pid: number) => void,
) {
  assertNoRoleKeys(env);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: repository,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const keep = (chunk: Buffer) => {
    // Fastify logs every request twice; only refusals and everything else are worth keeping.
    lines.push(
      ...String(chunk)
        .split("\n")
        .filter(
          (line) =>
            line &&
            !line.includes('"msg":"incoming request"') &&
            !/"statusCode":[23]\d\d,.*"msg":"request completed"/.test(line),
        ),
    );
    lines.splice(0, Math.max(0, lines.length - LOG_LINES));
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  let done = false;
  // A harness that dies without stop() must not leave a platform process behind.
  const killOnExit = () => child.kill("SIGKILL");
  process.once("exit", killOnExit);
  child.once("exit", () => {
    done = true;
    process.off("exit", killOnExit);
    onExit(child.pid!);
  });
  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    name,
    process: {
      env: Object.freeze({ ...env }),
      pid: child.pid!,
      logs: () => [...lines],
      exited: () => done,
    } satisfies PlatformProcess,
    async stop() {
      if (done) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped;
      clearTimeout(timer);
    },
    kill: () => child.kill("SIGKILL"),
  };
}

/**
 * Starts reaper.ts, which removes what the platform created if this process ends without stopping it,
 * and resolves once it has accepted `plan`: nothing may be created before that. `observe` sees every
 * message the reaper is told; `entry` and `readyTimeoutMs` let a test put a faulty reaper in place.
 */
async function startReaper(
  plan: ReaperPlan,
  observe?: (message: ReaperMessage) => void,
  { entry = "scripts/alpha/reaper.ts", readyTimeoutMs = REAPER_READY_TIMEOUT_MS } = {},
) {
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: repository,
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  // A reaper that is gone cannot be written to; `disarm` reports it.
  child.stdin.on("error", () => undefined);
  child.stdout.on("error", () => undefined);
  const tell = (message: ReaperMessage) => {
    child.stdin.write(JSON.stringify(message) + "\n");
    observe?.(message);
  };
  tell(plan);
  const answer = await new Promise<"ACCEPTED" | "REFUSED" | "EXITED" | "TIMEOUT">((resolve) => {
    const timer = setTimeout(() => resolve("TIMEOUT"), readyTimeoutMs);
    const settle = (answer: "ACCEPTED" | "REFUSED" | "EXITED") => {
      clearTimeout(timer);
      resolve(answer);
    };
    let said = "";
    child.stdout.on("data", (chunk) => {
      said += String(chunk);
      if (said.includes("\n")) settle(said.startsWith("accepted\n") ? "ACCEPTED" : "REFUSED");
    });
    child.once("close", () => settle("EXITED"));
  });
  // The one answer has been read, or none will be.
  child.stdout.destroy();
  if (answer !== "ACCEPTED") {
    child.kill("SIGKILL");
    await exited;
    throw new Error("LOCAL_ALPHA_REAPER_" + answer);
  }
  // It outlives this process by design, so it does not keep this one running.
  child.unref();
  (child.stdin as Socket).unref();
  return {
    tell,
    /** After a complete stop: nothing is left to remove. */
    async disarm() {
      child.ref();
      tell("done");
      child.stdin.end();
      await exited;
      if (child.exitCode !== 0) throw new Error("LOCAL_ALPHA_REAPER_EXITED: " + (child.exitCode ?? child.signalCode));
    },
  };
}

const json = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, body: await response.json().catch(() => null) };
};

/**
 * The environment of each platform service, without any key. The postgres backend starts the
 * processes with exactly these; the pglite backend runs the services in process and only checks
 * them, so both are held to the same rule.
 */
function platformEnvs(input: {
  rpcUrl: string;
  apiUrl: string;
  apiPort: number;
  indexerPort: number;
  specDirectory: string;
  schedule: WindowSchedule;
  publicReadLimit?: { capacity: number; refillPerSecond: number };
  corsOrigins?: readonly string[];
  databaseUrl: (login: "api" | "indexer" | "worker") => string;
}): Record<PlatformName, Record<string, string>> {
  const common = { PATH: process.env.PATH ?? "", BASE_SEPOLIA_RPC_URL: input.rpcUrl };
  return {
    api: {
      ...common,
      BLINK_API_MODE: "markets",
      API_HOST: "127.0.0.1",
      API_PORT: String(input.apiPort),
      API_DATABASE_URL: input.databaseUrl("api"),
      WALLET_BINDING_ORIGIN: input.apiUrl,
      SPEC_OBJECT_DIRECTORY: input.specDirectory,
      SPEC_PUBLIC_ORIGIN: input.apiUrl,
      BLINK_DEPLOYMENT_ID: DEPLOYMENT_ID,
      ...(input.publicReadLimit
        ? { API_PUBLIC_READ_LIMIT: `${input.publicReadLimit.capacity},${input.publicReadLimit.refillPerSecond}` }
        : {}),
      ...(input.corsOrigins ? { API_CORS_ORIGINS: input.corsOrigins.join(",") } : {}),
    },
    indexer: {
      ...common,
      CHAIN_INDEXER_ENABLED: "true",
      INDEXER_TX_TRACKING_ENABLED: "true",
      INDEXER_HOST: "127.0.0.1",
      INDEXER_PORT: String(input.indexerPort),
      INDEXER_DATABASE_URL: input.databaseUrl("indexer"),
      INDEXER_DEPLOYMENT_ID: DEPLOYMENT_ID,
      INDEXER_CHAIN_POLL_MS: String(INDEXER_POLL_MS),
    },
    worker: {
      ...common,
      WORKER_ENABLED: "true",
      WORKER_DATABASE_URL: input.databaseUrl("worker"),
      BLINK_DEPLOYMENT_ID: DEPLOYMENT_ID,
      FORECAST_PRE_CLOSE_LEAD_SECONDS: String(input.schedule.preCloseLeadSeconds),
      FORECAST_WINDOW_OPEN_SECONDS: String(input.schedule.openSeconds),
    },
  };
}

async function startPostgresPlatform(
  options: {
    adminUrl?: string;
    forecastSchedule?: WindowSchedule;
    publicReadLimit?: { capacity: number; refillPerSecond: number };
    accountCount?: number;
    /** Browser origins the API answers cross-origin reads for; unset leaves the API's own default. */
    corsOrigins?: readonly string[];
    /** Sees what the reaper is told: what was created, and each service that started or ended. */
    reaperObserver?: (message: ReaperMessage) => void;
    /** For the tests of the reaper's start: another program in its place, and how long to wait for it. */
    reaperProcess?: { entry?: string; readyTimeoutMs?: number };
  } = {},
) {
  const adminUrl = options.adminUrl ?? process.env.TEST_POSTGRES_ADMIN_URL;
  if (!adminUrl) throw new Error("TEST_POSTGRES_ADMIN_URL_REQUIRED");
  const schedule = options.forecastSchedule ?? ALPHA_FORECAST_SCHEDULE;

  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  const databaseName = "blink_alpha_" + suffix;
  const logins = {
    api: { user: "alpha_api_" + suffix, group: "blink_api" },
    indexer: { user: "alpha_indexer_" + suffix, group: "blink_indexer" },
    worker: { user: "alpha_worker_" + suffix, group: "blink_worker" },
    deployment: { user: "alpha_deploy_" + suffix, group: "blink_deployment_admin" },
  } as const;
  const passwords = Object.fromEntries(
    Object.keys(logins).map((role) => [role, randomBytes(18).toString("hex")]),
  ) as Record<keyof typeof logins, string>;
  const databaseUrl = (login?: keyof typeof logins) => {
    const url = new URL(adminUrl);
    url.pathname = "/" + databaseName;
    if (login) {
      url.username = logins[login].user;
      url.password = passwords[login];
    }
    return url.toString();
  };

  const specDirectory = join(tmpdir(), "blink-alpha-specs-" + suffix);
  // What the reaper is to remove, should this process end without stop(). Checked before anything
  // exists: the reaper refuses what it cannot read, and would then clean up nothing.
  const reaperTarget = {
    adminUrl,
    database: databaseName,
    roles: Object.values(logins).map((login) => login.user),
    specDirectory,
    controlApplication: "blink-alpha-control-" + suffix,
  };
  if (!isReaperPlan(reaperTarget))
    throw new Error(
      "LOCAL_ALPHA_PLAN_REFUSED: the admin URL must start with postgresql:// or postgres://, and TMPDIR must be an absolute path",
    );
  // Before anything exists, so that an interruption at any later point leaves nothing behind.
  const reaper = await startReaper(reaperTarget, options.reaperObserver, options.reaperProcess);
  const control = new pg.Client({ connectionString: adminUrl });
  try {
    await control.connect();
    // So that the reaper ends this session and no other. Set here, where the URL cannot override it.
    await control.query("SELECT set_config('application_name', $1, false)", [reaperTarget.controlApplication]);
  } catch (error) {
    await reaper.disarm();
    throw error;
  }
  const cleanups: (() => Promise<unknown>)[] = [];
  const pools: pg.Pool[] = [];
  const pool = (login?: keyof typeof logins) => {
    const created = new pg.Pool({ connectionString: databaseUrl(login), max: 3 });
    pools.push(created);
    return created;
  };
  let heartbeat: Heartbeat | undefined;
  const processes: ReturnType<typeof startProcess>[] = [];
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      heartbeat?.stop();
      await runCleanup([
        ...processes.map((p) => ["process " + p.name, () => p.stop()] as const),
        ...pools.map((p, index) => ["pool " + index, () => p.end()] as const),
        ...[...cleanups].reverse().map((cleanup, index) => ["cleanup " + index, cleanup] as const),
        ["drop database", () => control.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)],
        ...Object.values(logins).map(
          (login) => ["drop role " + login.user, () => control.query(`DROP ROLE IF EXISTS "${login.user}"`)] as const,
        ),
        ["close control connection", () => control.end()],
      ]);
      // Only after every step passed: otherwise the reaper tries again when this process ends.
      await reaper.disarm();
    })());

  try {
    await assertPortFree(WORKER_PORT, "ALPHA_WORKER_PORT_IN_USE");
    // Before the first CREATE, so that the reaper can wait for this session.
    reaper.tell({ controlBackend: (control as pg.Client & { processID: number }).processID });

    // Database: schema, one ordinary login per platform process, one for registration.
    await control.query(`CREATE DATABASE "${databaseName}"`);
    await migratePostgres(databaseUrl());
    for (const [role, login] of Object.entries(logins))
      await control.query(
        `CREATE ROLE "${login.user}" LOGIN PASSWORD '${passwords[role as keyof typeof logins]}' IN ROLE ${login.group}`,
      );

    // Chain: the alpha generation, deployed by a key that is not one of the actors.
    const anvil: Anvil = await startAnvil({ chainId: CHAIN_ID, ...(options.accountCount === undefined ? {} : { accountCount: options.accountCount }) });
    cleanups.push(() => anvil.stop());
    heartbeat = startHeartbeat(anvil);
    const { accounts } = anvil;
    const plan = await planProtocolDeployment({
      deployer: anvil.deployer.address,
      nonce: await anvil.publicClient.getTransactionCount({ address: anvil.deployer.address }),
      params: presets.alpha,
      treasury: accounts.keeper.address,
    });
    const deployment: ProtocolDeployment = await deployProtocol(
      anvil.wallet(anvil.deployer),
      anvil.publicClient,
      plan,
      { deploymentId: DEPLOYMENT_ID, releaseCommit: "0".repeat(40) },
    );
    const registrar = pool("deployment");
    await registerProtocolDeployment(
      registrar,
      deployment,
      await verifyProtocolDeployment(anvil.publicClient, deployment),
    );

    // The platform: three processes, each with an explicit environment and no key.
    const apiPort = await freePort();
    const indexerPort = await freePort();
    const apiUrl = "http://127.0.0.1:" + apiPort;
    await mkdir(specDirectory, { mode: 0o700 });
    cleanups.push(() => rm(specDirectory, { recursive: true, force: true }));
    const envs = platformEnvs({
      rpcUrl: anvil.url,
      apiUrl,
      apiPort,
      indexerPort,
      specDirectory,
      schedule,
      ...(options.publicReadLimit === undefined ? {} : { publicReadLimit: options.publicReadLimit }),
      ...(options.corsOrigins === undefined ? {} : { corsOrigins: options.corsOrigins }),
      databaseUrl,
    });
    const entries: Record<PlatformName, string> = {
      api: "apps/api/src/main.ts",
      indexer: "apps/indexer/src/main.ts",
      worker: "apps/worker/src/main.ts",
    };
    for (const name of ["api", "indexer", "worker"] as const) {
      const started = startProcess(name, entries[name], envs[name], (pid) => reaper.tell({ exited: pid }));
      processes.push(started);
      // A process that could not be spawned has no pid.
      if (started.process.pid !== undefined) reaper.tell({ started: started.process.pid });
    }
    const platform = Object.fromEntries(processes.map((p) => [p.name, p.process])) as Record<
      PlatformName,
      PlatformProcess
    >;
    const failureLogs = () =>
      processes.map((p) => `--- ${p.name} ---\n${p.process.logs().join("\n")}`).join("\n");
    const ready = async (what: string, url: string, owner: PlatformName) =>
      waitFor(
        what,
        async () => {
          if (platform[owner].exited()) throw new Error(owner + " exited\n" + failureLogs());
          return (await json(url).catch(() => null))?.status === 200 ? true : null;
        },
        READY_TIMEOUT_MS,
      );
    await Promise.all([
      ready("API ready", apiUrl + "/health/ready", "api"),
      ready("chain index health", `http://127.0.0.1:${indexerPort}/health/chain-index`, "indexer"),
      ready("worker ready", `http://127.0.0.1:${WORKER_PORT}/health/ready`, "worker"),
    ]);

    return {
      anvil,
      deployment,
      accounts,
      apiUrl,
      rpcUrl: anvil.url,
      deploymentId: DEPLOYMENT_ID,
      indexerUrl: `http://127.0.0.1:${indexerPort}`,
      workerUrl: `http://127.0.0.1:${WORKER_PORT}`,
      processes: platform,
      /** A login of the indexer role, for verifying the index against the journal. */
      indexerPool: pool("indexer"),
      logReader: protocolLogReader(anvil.publicClient as PublicClient, deployment),
      failureLogs,
      heartbeat,
      stop,
    };
  } catch (error) {
    // The startup failure is the primary error; a cleanup failure on top of it is only reported.
    await stop().catch((cleanupError) => console.error(String(cleanupError)));
    throw error;
  }
}

/** Anvil and the alpha generation, deployed by a key that is not one of the actors. */
async function deployAlphaGeneration(anvil: Anvil) {
  const { accounts } = anvil;
  const plan = await planProtocolDeployment({
    deployer: anvil.deployer.address,
    nonce: await anvil.publicClient.getTransactionCount({ address: anvil.deployer.address }),
    params: presets.alpha,
    treasury: accounts.keeper.address,
  });
  return deployProtocol(anvil.wallet(anvil.deployer), anvil.publicClient, plan, {
    deploymentId: DEPLOYMENT_ID,
    releaseCommit: "0".repeat(40),
  });
}

/**
 * The API, the chain indexer, transaction tracking and the worker in this process, over a PGlite
 * database that has every migration. The services are wired as the `main.ts` of each app wires them
 * (the same stores, services and job handlers); the processes' own startup checks that need
 * database roles and a production clock are not applicable here.
 */
async function startPglitePlatform(
  options: {
    forecastSchedule?: WindowSchedule;
    /** The API's public read bucket per client IP; every agent of a test shares one loopback IP. */
    publicReadLimit?: { capacity: number; refillPerSecond: number };
    accountCount?: number;
  } = {},
) {
  const schedule = options.forecastSchedule ?? ALPHA_FORECAST_SCHEDULE;
  const cleanups: (readonly [string, () => Promise<unknown>])[] = [];
  let heartbeat: Heartbeat | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      heartbeat?.stop();
      await runCleanup([...cleanups].reverse());
    })());
  try {
    const anvil = await startAnvil({ chainId: CHAIN_ID, ...(options.accountCount === undefined ? {} : { accountCount: options.accountCount }) });
    cleanups.push(["anvil", () => anvil.stop()]);
    heartbeat = startHeartbeat(anvil);
    const database = await createTestDatabase();
    cleanups.push(["database", () => database.close()]);
    const { pool } = database;
    const deployment: ProtocolDeployment = await deployAlphaGeneration(anvil);
    await registerProtocolDeployment(pool, deployment, await verifyProtocolDeployment(anvil.publicClient, deployment));

    const apiPort = await freePort();
    const apiUrl = "http://127.0.0.1:" + apiPort;
    const specDirectory = await mkdtemp(join(tmpdir(), "blink-alpha-specs-"));
    cleanups.push(["spec directory", () => rm(specDirectory, { recursive: true, force: true })]);
    // The same key-free environments the postgres backend starts its processes with.
    for (const env of Object.values(
      platformEnvs({
        rpcUrl: anvil.url,
        apiUrl,
        apiPort,
        indexerPort: 0,
        specDirectory,
        schedule,
        ...(options.publicReadLimit === undefined ? {} : { publicReadLimit: options.publicReadLimit }),
        databaseUrl: () => "pglite://in-process",
      }),
    ))
      assertNoRoleKeys(env);

    const logs = protocolLogReader(anvil.publicClient as PublicClient, deployment);
    const reader = postgresProtocolReader(pool, DEPLOYMENT_ID);
    const chainIndexer = startChainIndexer({
      indexer: createChainIndexer({
        store: postgresProtocolIndexStore(pool),
        reader: logs,
        deploymentId: DEPLOYMENT_ID,
        marketAddress: deployment.generation.markets,
        deploymentBlock: BigInt(deployment.startBlock),
        workerId: "pglite-platform",
      }),
      pollIntervalMs: INDEXER_POLL_MS,
      onError: (code) => console.error("INDEXER_CHAIN_SYNC_ERROR:" + code),
    });
    cleanups.push(["chain indexer", () => chainIndexer.stop()]);
    const tracker = createTxTracker({
      store: postgresTxTrackingStore(pool),
      reader: txReceiptReader(anvil.publicClient),
      manifest: (id) => txTrackingManifest(pool, id),
    });
    let tracking = Promise.resolve();
    const trackTimer = setInterval(() => {
      tracking = tracking.then(() => tracker.trackOnce(50).then(() => undefined)).catch(() => undefined);
    }, TX_TRACKING_MS);
    cleanups.push(["transaction tracking", async () => (clearInterval(trackTimer), tracking)]);

    // The worker: forecast windows, scoring and the outbox, in the jobs the real worker runs.
    registerEvaluationHandler(pool as never, reader, DEPLOYMENT_ID);
    const queue = postgresJobQueue(pool);
    const research = buildResearch({
      pool: pool as never,
      queue,
      reader,
      deploymentId: DEPLOYMENT_ID,
      schedule,
    });
    const jobs = startJobLoops({
      queue,
      alertHandler: async () => undefined,
      handlers: { ...workerHandlers, ...research.handlers },
      workerId: "pglite-platform",
      onError: (code) => console.error("WORKER_JOB_ERROR:" + code),
    });
    cleanups.push(["job loops", () => jobs.stop()]);
    let background = Promise.resolve();
    const run = (work: () => Promise<unknown>, code: string) =>
      (background = background.then(work).then(
        () => undefined,
        () => console.error(code),
      ));
    const outboxTimer = setInterval(
      () => void run(() => dispatchOutbox(pool, outboxMapping), "WORKER_OUTBOX_DISPATCH_FAILED"),
      OUTBOX_DISPATCH_MS,
    );
    const scheduleTimer = setInterval(
      () =>
        void run(
          () => Promise.all([research.tick(), scheduleEvaluation(pool as never)]),
          "WORKER_SCHEDULE_FAILED",
        ),
      SCHEDULE_MS,
    );
    cleanups.push(["worker timers", async () => (clearInterval(outboxTimer), clearInterval(scheduleTimer), background)]);
    void run(() => research.tick(), "WORKER_SCHEDULE_FAILED");

    const verifier = viemSignatureVerifier(anvil.publicClient);
    const signatureLimits = signatureCheckLimits();
    const identity = createIdentityService(postgresIdentityStore(pool), identityCrypto, apiUrl, {
      verifier,
      reader,
    });
    const content = postgresContentStore(pool, fileObjectStore(specDirectory));
    const api = buildApi({
      identity,
      stage: "m2-markets",
      publicReadLimit: options.publicReadLimit ?? { capacity: 60, refillPerSecond: 1 },
      services: [
        createMetricsService({ store: postgresEvaluationStore(pool, DEPLOYMENT_ID) }),
        createContentService({ store: content, identity, reader, publicOrigin: apiUrl }),
        createSuggestionService({ store: postgresSuggestionStore(pool), identity, reader }),
        createRfqService({
          store: postgresRfqStore(pool, DEPLOYMENT_ID),
          identity,
          reader,
          verifier,
          signatureLimits,
          deployment: {
            markets: deployment.generation.markets,
            maxFillShares: deployment.params.maxFillShares,
            unit: collateralOf(deployment).unit,
            feeBps: deployment.params.feeBps,
            makerFeeShareBps: deployment.params.makerFeeShareBps,
          },
        }),
        createTxTrackingService({
          store: postgresTxTrackingStore(pool),
          chain: viemTxLookup(anvil.publicClient),
          lookupLimits: transactionLookupLimits(),
          identity,
          reader,
          deploymentId: DEPLOYMENT_ID,
        }),
        createForecastService({
          store: postgresForecastStore(pool, DEPLOYMENT_ID),
          identity,
          reader,
          verifier,
          signatureLimits,
          deployment: { markets: deployment.generation.markets, anchor: deployment.shared.anchor },
          content,
        }),
        createMarketReadService({
          store: postgresMarketReadStore(pool),
          reader,
          content,
          deployment: () => loadProtocolDeployment(pool, DEPLOYMENT_ID).catch(() => null),
          unit: collateralOf(deployment).unit,
        }),
      ],
    });
    api.log.level = "silent";
    cleanups.push(["api", () => api.close()]);
    await api.listen({ port: apiPort, host: "127.0.0.1" });
    await waitFor("chain index health", async () => (await chainIndexer.health()).ready, READY_TIMEOUT_MS);

    return {
      anvil,
      deployment,
      accounts: anvil.accounts,
      apiUrl,
      rpcUrl: anvil.url,
      deploymentId: DEPLOYMENT_ID,
      indexerPool: pool,
      logReader: logs,
      heartbeat,
      stop,
    };
  } catch (error) {
    await stop().catch((cleanupError) => console.error(String(cleanupError)));
    throw error;
  }
}

export type AlphaPlatform = {
  apiUrl: string;
  rpcUrl: string;
  /** The web app is optional for a drill and neither backend starts it. */
  webUrl?: string | undefined;
  deploymentId: string;
  heartbeat: Heartbeat;
  stop(): Promise<void>;
  /** The local node, its funded public test accounts and the deployed generation, for the harness. */
  anvil: Anvil;
  deployment: ProtocolDeployment;
  accounts: Anvil["accounts"];
};
export type PostgresPlatform = Awaited<ReturnType<typeof startPostgresPlatform>>;

export function startAlphaPlatform(options: {
  backend: "postgres";
  adminUrl?: string;
  forecastSchedule?: WindowSchedule;
  publicReadLimit?: { capacity: number; refillPerSecond: number };
  accountCount?: number;
  corsOrigins?: readonly string[];
  reaperObserver?: (message: ReaperMessage) => void;
  reaperProcess?: { entry?: string; readyTimeoutMs?: number };
}): Promise<PostgresPlatform>;
export function startAlphaPlatform(options: {
  backend: "pglite";
  forecastSchedule?: WindowSchedule;
  publicReadLimit?: { capacity: number; refillPerSecond: number };
  accountCount?: number;
}): Promise<AlphaPlatform>;
/**
 * Starts the platform (see the top of this file). The postgres backend answers with the processes,
 * their logs and the index login as well, which the local alpha harness uses.
 */
export function startAlphaPlatform(
  options:
    | { backend: "postgres"; adminUrl?: string; forecastSchedule?: WindowSchedule; publicReadLimit?: { capacity: number; refillPerSecond: number }; accountCount?: number; corsOrigins?: readonly string[]; reaperObserver?: (message: ReaperMessage) => void; reaperProcess?: { entry?: string; readyTimeoutMs?: number } }
    | {
        backend: "pglite";
        forecastSchedule?: WindowSchedule;
        publicReadLimit?: { capacity: number; refillPerSecond: number };
        accountCount?: number;
      },
): Promise<AlphaPlatform> {
  return options.backend === "postgres" ? startPostgresPlatform(options) : startPglitePlatform(options);
}
