import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseEventLogs,
  toBytes,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { verifyProof, merkleRoot } from "../../packages/domain/src/forecast-merkle.ts";
import {
  BlinkApiError,
  NO_CONTENT_HASH,
  collateralOf,
  createBlinkClient,
  forecastDigest,
  forecastLeaf,
  forecastTypedData,
  minTakerFeeOf,
  verifySignedQuote,
} from "../../packages/client/src/index.ts";
import { isReaperPlan, type ReaperPlan } from "../../scripts/alpha/reaper-messages.ts";
import { assertNoRoleKeys } from "../../packages/runtime/src/index.ts";
import { quoteTypes, type QuoteFields } from "../../packages/schemas/src/index.ts";
import { rebuildChainProjection } from "../../packages/application/src/chain-indexer.ts";
import { postgresProtocolIndexStore } from "../../packages/adapters/src/protocol-index-store.ts";
import {
  ALPHA_FORECAST_SCHEDULE,
  ROLE,
  protocolAbi,
  startLocalAlpha,
  waitFor,
  type LocalAlpha,
  type PlatformName,
} from "../../scripts/local-alpha.ts";
import { contractWalletArtifacts } from "../helpers/contract-wallet.ts";

/**
 * P2 spec 2.1.3 / Task 11: the infrastructure alone (the real API, indexer and worker as separate
 * processes with explicit key-free environments, a real PostgreSQL and Anvil) serves a full normal
 * market lifecycle for independent actors that reach it only through the public API, `@blink/client`
 * and the contracts. `pnpm alpha:local` runs this file.
 *
 * Time: real time. The alpha protocol periods are 60 s (creation window, challenge window), so the
 * scenario waits for chain time with `waitForChainTime` (a condition on the chain head, which a
 * heartbeat keeps moving) and for the platform with polling. The database clock and the chain clock
 * both follow the wall clock; no clock offset or chain timestamp is shifted, because the API and the
 * worker refuse a shifted business clock. About six minutes in total.
 */
const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL;
const skip = adminUrl
  ? false
  : "TEST_POSTGRES_ADMIN_URL is not set: the local alpha needs a dedicated PostgreSQL with CREATEDB and CREATEROLE";
if (skip) console.error("local-alpha test skipped: " + skip);

// 100 vault shares.
const MAKER_DEPOSIT = 100n * 10n ** 18n;
/**
 * The deadline budget, in seconds. Every deadline-bound step is guarded by `requireRemaining` right
 * before it runs, and the market's lifetime after opening is the explicit sum of these budgets, so a
 * runner too slow for the scenario fails with the step name instead of racing a deadline.
 */
const FORECAST_LEAD = BigInt(ALPHA_FORECAST_SCHEDULE.preCloseLeadSeconds);
/** The worker plans windows per 30 s bucket and the index follows the chain: a window shows up within this. */
const WINDOW_PLAN_SECONDS = 45n;
const FORECAST_SUBMIT_SECONDS = 10n; // one signed forecast, request included
const ROOT_CHECK_SECONDS = 5n; // the sealed-root read must happen before the window closes
const FORECAST_BUDGET_SECONDS = 2n * FORECAST_SUBMIT_SECONDS + ROOT_CHECK_SECONDS;
const RFQ_FLOW_SECONDS = 35n; // create an RFQ, two quotes, verify, approve and fill
const RFQ_APPROVE_SECONDS = 15n; // approval and fill must still fit in the quote's life and the market's
const RFQ_FILL_SECONDS = 8n; // the fill transaction alone
const QUOTE_TTL_SECONDS = 50n;
const FLOW_SLACK_SECONDS = 20n; // fill tracking and read-model waits between the two RFQs
const PROPOSE_SECONDS = 30n;
const MIN_OPEN_SECONDS = WINDOW_PLAN_SECONDS + FORECAST_BUDGET_SECONDS + 2n * RFQ_FLOW_SECONDS;
/** Market lifetime after it opens. */
const OPEN_FOR_SECONDS = MIN_OPEN_SECONDS + FLOW_SLACK_SECONDS;
// The forecasts must fit between the market's opening and the window's deadline.
assert.ok(OPEN_FOR_SECONDS - FORECAST_LEAD >= WINDOW_PLAN_SECONDS + FORECAST_BUDGET_SECONDS);
assert.ok(QUOTE_TTL_SECONDS > RFQ_FLOW_SECONDS);

/** Fails with the step, the seconds left and the budget when `deadline` is too close on the chain clock. */
async function requireRemaining(alpha: LocalAlpha, step: string, deadline: bigint, budget: bigint) {
  const remaining = deadline - (await alpha.chainNow());
  assert.ok(
    remaining >= budget,
    `${step}: ${remaining} s left before its deadline, the step needs ${budget} s (the runner is too slow for this scenario)`,
  );
}
const POLL_MS = 1500; // the public read limit refills one request per second
const wait = <T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 120_000) =>
  waitFor(what, read, timeoutMs, POLL_MS);

const quoteStruct = (q: QuoteFields) => ({
  marketId: BigInt(q.marketId),
  specHash: q.specHash as Hex,
  maker: q.maker as Hex,
  taker: q.taker as Hex,
  side: Number(q.side),
  quantity: BigInt(q.quantity),
  priceBps: Number(q.priceBps),
  validAfter: BigInt(q.validAfter),
  expiresAt: BigInt(q.expiresAt),
  nonce: BigInt(q.nonce),
  epoch: BigInt(q.epoch),
});

async function deployWallet(alpha: LocalAlpha, owner: LocalAccount) {
  const { wallet } = contractWalletArtifacts();
  const receipt = await alpha.anvil.publicClient.waitForTransactionReceipt({
    hash: await alpha.anvil
      .wallet(owner)
      .deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [owner.address] }),
  });
  assert.equal(receipt.status, "success");
  return receipt.contractAddress as Address;
}

test(
  "infrastructure alone serves a normal market lifecycle for independent actors",
  { skip, timeout: 900_000 },
  async () => {
    const started = Date.now();
    // One account beyond the ten named ones holds the second juror stake (see the stake below).
    const alpha = await startLocalAlpha({ adminUrl: adminUrl!, accountCount: 11 });
    let failure: unknown;
    try {
      await scenario(alpha);
      console.log("local alpha: lifecycle finished in " + Math.round((Date.now() - started) / 1000) + " s");
    } catch (error) {
      // Codes only: the processes print no secrets.
      console.error(alpha.failureLogs());
      failure = error;
    }
    // Every cleanup step runs; a cleanup failure never hides the scenario's own failure.
    try {
      await alpha.stop();
    } catch (cleanupError) {
      if (failure === undefined) throw cleanupError;
      console.error(String(cleanupError));
    }
    if (failure !== undefined) throw failure;
  },
);

/** What one platform created, as it tells its reaper. */
type PlatformNames = Pick<ReaperPlan, "database" | "roles" | "specDirectory" | "controlApplication">;

/** The line as the plan the reaper takes: nothing else names something to look up or to drop. */
const namesIn = (line: any): PlatformNames | undefined =>
  line?.database !== undefined && isReaperPlan({ ...line, adminUrl }) ? (line as PlatformNames) : undefined;

/** A line of the child as JSON; another line, whatever printed it, says nothing. */
function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};

/** Which of exactly these names exist. Never a search by prefix: the server can hold other platforms. */
async function existing(admin: pg.Client, { database, roles }: Pick<PlatformNames, "database" | "roles">) {
  const { rows } = await admin.query<{ name: string }>(
    `SELECT datname::text AS name FROM pg_database WHERE datname = $1
     UNION ALL SELECT rolname::text FROM pg_roles WHERE rolname = ANY($2)`,
    [database, roles],
  );
  return rows.map((row) => row.name).sort();
}

async function drop(admin: pg.Client, { database, roles }: Pick<PlatformNames, "database" | "roles">) {
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  for (const role of roles) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
}

async function create(admin: pg.Client, { database, roles }: Pick<PlatformNames, "database" | "roles">) {
  await admin.query(`CREATE DATABASE "${database}"`);
  for (const role of roles) await admin.query(`CREATE ROLE "${role}"`);
}

const ENDED = Symbol("ended");

/** The platform in a process of its own (tests/helpers/alpha-platform-child.ts). */
async function withPlatformProcess(
  run: (platform: {
    admin: pg.Client;
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    /** The first line the child prints that `pick` answers for. */
    printed<T>(what: string, pick: (line: any) => T | undefined): Promise<T>;
    names(): Promise<PlatformNames>;
    /** Once the child and its reaper, which shares its stderr, are both gone. */
    gone: Promise<unknown[]>;
    /** What exists of this platform, the given processes included. */
    left(pids?: readonly number[]): Promise<string[]>;
  }) => Promise<void>,
) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const temporary = await mkdtemp(join(tmpdir(), "blink-interrupt-"));
  const child = spawn(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("../helpers/alpha-platform-child.ts", import.meta.url))],
    { env: { ...process.env, TMPDIR: temporary }, detached: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const gone = once(child, "close");
  child.stderr.pipe(process.stderr, { end: false });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  const lines = (): any[] => output.split("\n").slice(0, -1).map(parsed);
  const find = <T>(pick: (line: any) => T | undefined) => lines().map(pick).find((found) => found !== undefined);
  const printed = <T>(what: string, pick: (line: any) => T | undefined) =>
    waitFor(
      what,
      // Its output has ended: nothing more will be printed, so waiting longer could find nothing.
      () => find(pick) ?? (child.stdout.readableEnded ? ENDED : undefined),
      120_000,
      20,
    ).then((found) => {
      assert.notEqual(found, ENDED, "the platform process ended by itself, before " + what);
      return found as T;
    });
  const names = () => printed("the names of the platform", namesIn);
  // From the platform's own list, not only from what the reaper was told: that is under test.
  const pids = () =>
    [...new Set<unknown>(lines().flatMap((line) => line?.ready ?? (line?.started ? [line.started] : [])))].filter(
      (pid): pid is number => Number.isInteger(pid) && (pid as number) > 1,
    );
  try {
    await run({
      admin,
      child,
      printed,
      names,
      gone,
      async left(services = pids()) {
        const platform = await names();
        return [
          ...(await existing(admin, platform)),
          // The directory is this test's own, so any spec directory in it is this platform's.
          ...(await readdir(temporary)).filter((entry) => entry.startsWith("blink-alpha-specs-")),
          ...services.filter(alive).map((pid) => "process " + pid),
        ];
      },
    });
  } finally {
    // What a failed run leaves of this platform, and only of this one, is removed here. SIGTERM, not
    // SIGKILL: the Anvil helper then stops its node.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await gone;
    for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL");
    const platform = find(namesIn);
    if (platform) await drop(admin, platform);
    await rm(temporary, { recursive: true, force: true });
    await admin.end();
  }
}

/**
 * Runs `run` while the server holds a database and logins named as another platform's would be, and
 * requires that they are still there afterwards, whether or not `run` passed.
 */
async function besideAnotherPlatform(run: () => Promise<void>) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const suffix = randomBytes(8).toString("hex");
  const other = {
    database: "blink_alpha_" + suffix,
    roles: ["api", "indexer", "worker", "deploy"].map((role) => `alpha_${role}_${suffix}`),
  };
  try {
    await create(admin, other);
    try {
      await run();
    } finally {
      assert.deepEqual(await existing(admin, other), [...other.roles, other.database].sort(), "another platform's objects");
    }
  } finally {
    await drop(admin, other);
    await admin.end();
  }
}

/**
 * Signals the platform's process (or its whole group, as a terminal's Ctrl-C does) at `at`, and
 * requires that nothing of the platform is left.
 */
const interrupt = (signal: NodeJS.Signals, target: "process" | "group", at: "database" | "ready") =>
  besideAnotherPlatform(() =>
    withPlatformProcess(async ({ admin, child, printed, names, gone, left }) => {
      const platform = await names();
      const existingAtPlan = await printed("what existed when the reaper was told", (line) => line?.existingAtPlan);
      assert.equal(existingAtPlan, 0, "the reaper is told what will be created before any of it exists");
      const existingAtSession = await printed("the reaper to be told the database session", (line) => line?.existingAtSession);
      assert.equal(existingAtSession, 0, "the reaper is told the database session before it creates anything");
      const controlBackend = await printed("the database session", (line) => line?.controlBackend as number | undefined);
      if (at === "ready") {
        await printed("the platform to be ready", (line) => line?.ready);
        // What the reaper was told is what was created, so that looking for it afterwards means something.
        assert.deepEqual(await existing(admin, platform), [...platform.roles, platform.database].sort());
        assert.ok(existsSync(platform.specDirectory), "the spec directory the reaper was told of");
        // The reaper ends that session only if it says it is this platform's.
        const { rows } = await admin.query("SELECT application_name FROM pg_stat_activity WHERE pid = $1", [controlBackend]);
        assert.deepEqual(rows, [{ application_name: platform.controlApplication }], "the identity of the database session");
      } else
        await waitFor("the database", async () => (await existing(admin, platform)).includes(platform.database), 120_000, 20);
      process.kill(target === "group" ? -child.pid! : child.pid!, signal);
      await gone;
      assert.equal(child.signalCode, signal, "the process ends by the signal it was sent");
      // A killed service can outlive the reaper for a moment: until nothing is left or the time is up.
      const deadline = Date.now() + 10_000;
      let remaining = await left();
      while (remaining.length && Date.now() < deadline) {
        await delay(100);
        remaining = await left();
      }
      assert.deepEqual(remaining, [], "left behind by " + signal + " to the " + target + " at the " + at);
    }),
  );

/** A plan as the platform would make it, for objects of this test's own. */
function ownPlan() {
  assert.ok(adminUrl, "TEST_POSTGRES_ADMIN_URL_REQUIRED");
  const suffix = randomBytes(8).toString("hex");
  return {
    adminUrl,
    database: "blink_alpha_" + suffix,
    roles: ["api", "indexer", "worker", "deploy"].map((role) => `alpha_${role}_${suffix}`),
    specDirectory: join(tmpdir(), "blink-alpha-specs-" + suffix),
    controlApplication: "blink-alpha-control-" + suffix,
  };
}

/** A connected client that says it is `application`, and its server session. */
async function session(application?: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  // A terminated session also reports it here; the queries are what the tests look at.
  client.on("error", () => undefined);
  await client.connect();
  if (application) await client.query("SELECT set_config('application_name', $1, false)", [application]);
  return { client, pid: (client as pg.Client & { processID: number }).processID };
}

/** The reaper, told a plan and a database session by a platform that then ends without stopping. */
async function reap(plan: ReaperPlan, controlBackend: number) {
  const reaper = spawn(process.execPath, ["--import", "tsx", "scripts/alpha/reaper.ts", "200"], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  const closed = once(reaper, "close");
  reaper.stdin.end(JSON.stringify(plan) + "\n" + JSON.stringify({ controlBackend }) + "\n");
  await closed;
  return reaper.exitCode;
}

test("a control session that does not end is ended before the drops", { timeout: 180_000 }, async () => {
  const plan = ownPlan();
  const [admin, holder, control] = [await session(), await session(), await session(plan.controlApplication)];
  try {
    const lock = randomBytes(4).readInt32BE();
    await holder.client.query("SELECT pg_advisory_lock($1)", [lock]);
    // A CREATE still to come on the platform's session: it runs as soon as the lock is free.
    const pending = control.client.query(`SELECT pg_advisory_lock(${lock}); CREATE ROLE "${plan.roles[0]}"`).then(
      () => "ran",
      (error: Error) => error.message,
    );
    const exitCode = await reap(plan, control.pid);
    await holder.client.query("SELECT pg_advisory_unlock($1)", [lock]);
    const outcome = await pending;
    assert.deepEqual(await existing(admin.client, plan), [], "created after the drops: the pending statement " + outcome);
    assert.equal(exitCode, 0);
  } finally {
    await drop(admin.client, plan);
    await Promise.all([admin, holder, control].map(({ client }) => client.end()));
  }
});

// The platform's session can be gone and its pid given to another one before the reaper looks.
test("a session that is not the platform's is left alone, and does not hold up the drops", { timeout: 180_000 }, async () => {
  const plan = ownPlan();
  const [admin, other] = [await session(), await session(ownPlan().controlApplication)];
  try {
    await create(admin.client, plan);
    const exitCode = await reap(plan, other.pid);
    await assert.doesNotReject(other.client.query("SELECT 1"), "the reaper ended a session that is not the platform's");
    assert.deepEqual(await existing(admin.client, plan), []);
    assert.equal(exitCode, 0);
  } finally {
    await drop(admin.client, plan);
    await Promise.all([admin, other].map(({ client }) => client.end()));
  }
});

// The cases an interrupted command meets: Ctrl-C while the database is being set up, a stop of the one
// process once the platform is up, and a kill that no code in the process survives (what a test
// runner's process.exit() also amounts to: none of the caller's own cleanup runs).
for (const [signal, target, at] of [
  ["SIGINT", "group", "database"],
  ["SIGTERM", "process", "ready"],
  ["SIGKILL", "process", "database"],
] as const)
  test(`${signal} to the ${target} at the ${at} leaves nothing of the platform`, { timeout: 180_000 }, async () => {
    assert.ok(adminUrl, "TEST_POSTGRES_ADMIN_URL_REQUIRED");
    await interrupt(signal, target, at);
  });

test("a service that ended is withdrawn from the processes the reaper kills", { timeout: 180_000 }, async () => {
  assert.ok(adminUrl, "TEST_POSTGRES_ADMIN_URL_REQUIRED");
  await withPlatformProcess(async ({ printed }) => {
    const [api] = await printed("the platform to be ready", (line) => line?.ready as number[] | undefined);
    process.kill(api!, "SIGKILL");
    await printed("the reaper to be told that process " + api + " ended", (line) => (line?.exited === api ? true : undefined));
  });
});

test("a platform that was stopped leaves its reaper nothing to remove", { timeout: 180_000 }, async () => {
  assert.ok(adminUrl, "TEST_POSTGRES_ADMIN_URL_REQUIRED");
  await withPlatformProcess(async ({ admin, child, printed, names, gone, left }) => {
    const platform = await names();
    await printed("the platform to be ready", (line) => line?.ready);
    child.stdin.write("stop\n");
    await printed("the platform to stop", (line) => line?.stopped);
    assert.deepEqual(await left(), [], "left behind by stop()");
    // The same names again, now someone else's: a reaper that is still waiting would remove them.
    await create(admin, platform);
    await mkdir(platform.specDirectory);
    child.kill("SIGKILL");
    await gone;
    assert.deepEqual(
      (await left([])).sort(),
      [...platform.roles, platform.database, basename(platform.specDirectory)].sort(),
      "removed after stop()",
    );
  });
});

async function scenario(alpha: LocalAlpha) {
  const { anvil, deployment: d, markets, accounts, write, read } = alpha;
  const mread = <T = any>(fn: string, args: readonly unknown[] = []) =>
    read<T>(markets, protocolAbi.markets, fn, args);
  const anonymous = createBlinkClient(alpha.apiUrl);
  const as = (apiKey: string) => createBlinkClient(alpha.apiUrl, apiKey);
  const events = (receipt: { logs: readonly any[] }, abi: Abi, eventName: string) =>
    parseEventLogs({ abi, logs: receipt.logs as never, eventName } as never) as unknown as {
      args: Record<string, any>;
    }[];

  // The actors: distinct Anvil accounts, none of them the deployer or the treasury.
  const creator = accounts.admin;
  const makerEoa = accounts.maker;
  const proposer = accounts.proposer;
  const walletOwner = accounts.challenger;
  const juror = accounts.arbiter;
  const secondJuror = anvil.account(10);
  const keeper = accounts.minter; // opens, finalizes, distributes and anchors: all permissionless
  const taker = accounts.taker;
  const forecasterA = accounts.taker2;
  const forecasterB = taker; // the taker also forecasts, with a second role

  // --- Identity and roles (faucet claim, registration, role stakes) -------------------------------
  assert.equal((await anonymous.getConfig()).chainId, 84532);
  assert.deepEqual((await anonymous.getDeployment()).deployment.generation, d.generation);
  await alpha.onboard(creator, ROLE.CREATOR);
  // Market creation is bounded by what the jurors have at stake: the stake that carries a level-0 round costs a tenth
  // of its value, so the market of 100 pairs needs 2,000 tokens, two faucet grants.
  const stake = 1000n * 10n ** 18n;
  for (const staker of [juror, secondJuror]) {
    await alpha.onboard(staker, null);
    await write(staker, d.shared.token, erc20Abi as Abi, "approve", [d.generation.jurors, stake]);
    await write(staker, d.generation.jurors, protocolAbi.jurors, "stake", [stake]);
  }

  // --- A human suggestion, claimed by the creator and linked by suggestionId ----------------------
  const { id: suggestionId } = await anonymous.submitSuggestion({
    text: "Will the local alpha market resolve YES within the hour?",
    sourceUrls: ["https://example.com/local-alpha"],
  });
  assert.equal((await anonymous.getSuggestion(suggestionId)).status, "OPEN");
  const creatorApi = as(await alpha.apiKeyFor(creator));
  assert.equal((await creatorApi.claimSuggestion(suggestionId)).status, "CLAIMED");

  // --- The other actors join before the market exists: their delays then cannot eat the market's deadlines --------------------------------------------
  await alpha.onboard(taker, ROLE.TAKER);
  await alpha.joinRole(taker, ROLE.FORECASTER);
  await alpha.onboard(makerEoa, ROLE.MAKER);
  await write(makerEoa, markets, protocolAbi.markets, "depositMaker", [MAKER_DEPOSIT]);
  await alpha.onboard(forecasterA, ROLE.FORECASTER);
  await alpha.onboard(proposer, ROLE.PROPOSER);
  // The second maker is a contract wallet (ERC-1271), owned by walletOwner and acting through execute.
  const walletMaker = await deployWallet(alpha, walletOwner);
  const walletAbi = contractWalletArtifacts().wallet.abi;
  for (const [address, abi, fn, args] of [
    ...alpha.onboardingCalls(ROLE.MAKER, walletMaker),
    [markets, protocolAbi.markets, "depositMaker", [MAKER_DEPOSIT]] as [string, Abi, string, readonly unknown[]],
  ])
    await write(walletOwner, walletMaker, walletAbi, "execute", [
      address,
      0n,
      encodeFunctionData({ abi, functionName: fn, args } as never),
    ]);
  const key = {
    taker: await alpha.apiKeyFor(taker),
    maker: await alpha.apiKeyFor(makerEoa),
    // The wallet joined through `execute`, which `onboard` did not see.
    wallet: await alpha.apiKeyFor(walletOwner, walletMaker, [ROLE.MAKER]),
    forecasterA: await alpha.apiKeyFor(forecasterA),
  };
  // `apiKeyFor` returned only once the index showed this role.
  const account = await anonymous.getAccount({ address: walletMaker });
  assert.equal(account.roles.MAKER?.hasRole, true);
  assert.equal(account.registered, true);

  // --- Template, content upload and market creation -----------------------------------------------
  const templateReceipt = await write(creator, markets, protocolAbi.markets, "registerTemplate", [
    1, // B_VERIFIABLE
    keccak256(toBytes("local-alpha-parser")),
    "ipfs://local-alpha-template",
  ]);
  const templateId = events(templateReceipt, protocolAbi.markets, "TemplateRegistered")[0]!.args.templateId as Hex;
  const specBytes = new TextEncoder().encode(
    JSON.stringify({
      schema: "blink.market-spec/0.2",
      title: "Local alpha market",
      question: "Does the local alpha scenario finish with YES?",
      class: "B",
      resolution: { yes: "The proposer says YES.", no: "The proposer says NO." },
      sources: ["https://example.com/local-alpha"],
      suggestionId,
    }),
  );
  const specHash = keccak256(specBytes);
  const uploaded = await creatorApi.uploadContent(specBytes, "application/json");
  assert.equal(uploaded.hash, specHash);
  const createdAt = (await anvil.publicClient.getBlock()).timestamp;
  // openAt = creation + the class window (60 s) + the first-use extra window (30 s). Every actor is
  // onboarded already, so the market's whole lifetime is spent on the steps that need it.
  const closeAt = createdAt + 90n + OPEN_FOR_SECONDS;
  const proposalDeadline = closeAt + 120n;
  const created = await write(creator, markets, protocolAbi.markets, "createMarket", [
    {
      templateId,
      specHash,
      specURI: alpha.apiUrl + "/v1/content/" + specHash,
      replay: false,
      closeAt,
      proposalDeadline,
      hardDeadline: proposalDeadline + 400n,
      maxPairs: 10n,
    },
  ]);
  const marketId = events(created, protocolAbi.markets, "MarketCreated")[0]!.args.marketId as bigint;
  const ref = { marketId: String(marketId) };
  const onChain = await mread("getMarket", [marketId]);
  const openAt = BigInt(onChain.openAt);
  assert.equal(BigInt(onChain.closeAt), closeAt);
  // The creation transaction lands a little after the block read above; the slack covers that delay.
  assert.ok(
    closeAt - openAt >= MIN_OPEN_SECONDS,
    `the market is open for ${closeAt - openAt} s, the scenario needs ${MIN_OPEN_SECONDS} s`,
  );

  // The suggestion shows MARKET_CREATED as soon as the index has the linked market.
  const linked = await wait("suggestion MARKET_CREATED", async () => {
    const found = await anonymous.getSuggestion(suggestionId);
    return found.status === "MARKET_CREATED" ? found : null;
  });
  assert.deepEqual(linked.specHashes, [specHash]);
  assert.equal((await anonymous.getMarket(ref)).market.state, "PENDING");
  assert.deepEqual(await anonymous.getMarketSpec(ref, specHash).then((s) => s.suggestionId), suggestionId);

  // --- Open ----------------------------------------------------------------------------------------
  await alpha.waitForChainTime(openAt);
  await write(keeper, markets, protocolAbi.markets, "open", [marketId]);
  await wait("market OPEN", async () => (await anonymous.getMarket(ref)).market.state === "OPEN");

  // --- Signed forecasts in the PRE_CLOSE window --------------------------------------------------
  const window = await wait("PRE_CLOSE window open", async () => {
    const page = await anonymous.listForecastWindows(ref);
    return page.items.find((w) => w.horizonType === "PRE_CLOSE" && w.status === "OPEN") ?? null;
  }, 60_000);
  assert.equal(BigInt(window.deadline), closeAt - FORECAST_LEAD);
  const windowDeadline = BigInt(window.deadline);
  await requireRemaining(alpha, "forecast window found", windowDeadline, FORECAST_BUDGET_SECONDS);
  const answers: { digest: Hex; leaf: Hex }[] = [];
  for (const [signer, apiKey, probabilityBps] of [
    [forecasterA, key.forecasterA, 7200],
    [forecasterB, key.taker, 6400],
  ] as const) {
    await requireRemaining(
      alpha,
      `forecast submission by ${signer.address}`,
      windowDeadline,
      FORECAST_SUBMIT_SECONDS + ROOT_CHECK_SECONDS,
    );
    const message = {
      forecaster: signer.address.toLowerCase(),
      markets,
      marketId: ref.marketId,
      horizon: window.horizon,
      scheduledAt: window.scheduledAt,
      probabilityBps,
      contentHash: NO_CONTENT_HASH,
    };
    const signature = await signer.signTypedData(forecastTypedData({ anchor: d.shared.anchor, message }));
    const receipt = await as(apiKey).submitForecast(ref, {
      horizon: window.horizon,
      scheduledAt: window.scheduledAt,
      probabilityBps,
      contentHash: NO_CONTENT_HASH,
      signature,
    });
    const digest = forecastDigest({ anchor: d.shared.anchor, message });
    assert.deepEqual(receipt, { digest, leaf: forecastLeaf(digest) });
    answers.push(receipt as { digest: Hex; leaf: Hex });
  }
  // Sealed until the deadline: an outsider sees no root and no leaves.
  await requireRemaining(alpha, "sealed-root check", windowDeadline, ROOT_CHECK_SECONDS);
  assert.equal((await anonymous.getForecastWindow({ windowId: window.windowId })).root, null);

  // --- RFQ with two makers: one EOA and one contract wallet, the taker fills the best --------------
  let nonce = BigInt(Date.now()) * 1000n;
  const quoteFrom = async (maker: Address, quantity: string, priceBps: string): Promise<QuoteFields> => {
    const now = await alpha.chainNow();
    return {
      marketId: ref.marketId,
      specHash,
      maker: maker.toLowerCase(),
      taker: taker.address.toLowerCase(),
      side: "0",
      quantity,
      priceBps,
      validAfter: String(now),
      expiresAt: String(now + QUOTE_TTL_SECONDS),
      nonce: String(nonce++),
      epoch: String(await mread("makerEpoch", [maker])),
    };
  };
  const sign = (signer: LocalAccount, quote: QuoteFields) =>
    signer.signTypedData({
      domain: { name: "Blink RFQ", version: "0.2", chainId: 84532, verifyingContract: markets },
      types: quoteTypes,
      primaryType: "Quote",
      message: quoteStruct(quote),
    });
  const takerApi = as(key.taker);
  const trusted = (await takerApi.getDeployment()).deployment;
  /** The taker's side of a fill: check the quote itself, approve what it can cost, fill on chain. */
  const fill = async (label: string, quantity: string, best: { quote: QuoteFields; signature: string }) => {
    const expiresAt = BigInt(best.quote.expiresAt);
    const verified = await verifySignedQuote(best.quote, best.signature as Hex, {
      publicClient: anvil.publicClient,
      deployment: trusted,
      unit: collateralOf(trusted).unit,
      market: (await takerApi.getMarket(ref)).market,
      rfq: { marketId: ref.marketId, side: "YES", quantity, taker: taker.address },
      now: await alpha.chainNow(),
      feeBps: trusted.params.feeBps,
      minTakerFee: minTakerFeeOf(trusted.params),
    });
    await requireRemaining(alpha, `${label} approval: quote expiry`, expiresAt, RFQ_APPROVE_SECONDS);
    await requireRemaining(alpha, `${label} approval: market close`, closeAt, RFQ_APPROVE_SECONDS);
    await write(taker, collateralOf(d).address, erc20Abi as Abi, "approve", [markets, verified.maxCost]);
    await requireRemaining(alpha, `${label} fill: quote expiry`, expiresAt, RFQ_FILL_SECONDS);
    await requireRemaining(alpha, `${label} fill: market close`, closeAt, RFQ_FILL_SECONDS);
    const receipt = await write(taker, markets, protocolAbi.markets, "fillQuote", [
      quoteStruct(best.quote),
      best.signature,
    ]);
    const filled = events(receipt, protocolAbi.markets, "QuoteFilled")[0]!.args;
    assert.equal(filled.digest, verified.digest);
    return { receipt, verified };
  };

  await requireRemaining(alpha, "first RFQ creation", closeAt, RFQ_FLOW_SECONDS);
  const rfq = await takerApi.createRfq({ marketId: ref.marketId, side: "YES", quantity: "5" });
  const eoaQuote = await quoteFrom(makerEoa.address, "5", "4500");
  const walletQuote = await quoteFrom(walletMaker, "5", "4000");
  const eoaPosted = await as(key.maker).postQuote(rfq.rfqId, { quote: eoaQuote, signature: await sign(makerEoa, eoaQuote) });
  const walletPosted = await as(key.wallet).postQuote(rfq.rfqId, {
    quote: walletQuote,
    signature: await sign(walletOwner, walletQuote),
  });
  assert.deepEqual((await as(key.maker).listRfqs()).items.map((r) => r.rfqId), [rfq.rfqId]);
  const quotes = (await takerApi.listQuotes(rfq.rfqId)).items;
  assert.deepEqual(quotes.map((q) => q.quote.priceBps), ["4000", "4500"]);
  const first = await fill("first fill", "5", quotes[0]!);
  assert.equal(first.verified.digest, walletPosted.digest);
  assert.notEqual(first.verified.digest, eoaPosted.digest);
  // The platform follows the fill through the transaction hash the taker registered.
  const tracked = await takerApi.trackTransaction({ txHash: first.receipt.transactionHash });
  const tracking = await wait("fill transaction tracked", async () => {
    const found = await takerApi.getTransaction({ deploymentId: d.deploymentId, txHash: first.receipt.transactionHash });
    return ["INCLUDED", "FINALIZED"].includes(found.status) ? found : null;
  });
  assert.ok(tracked.trackingId);
  assert.equal(tracking.rejectReason, null);
  // A second RFQ filled from the EOA maker, so both signature paths settle on chain.
  await requireRemaining(alpha, "second RFQ creation", closeAt, RFQ_FLOW_SECONDS);
  const rfq2 = await takerApi.createRfq({ marketId: ref.marketId, side: "YES", quantity: "3" });
  const eoaQuote2 = await quoteFrom(makerEoa.address, "3", "5000");
  await as(key.maker).postQuote(rfq2.rfqId, { quote: eoaQuote2, signature: await sign(makerEoa, eoaQuote2) });
  await fill("second fill", "3", (await takerApi.listQuotes(rfq2.rfqId)).items[0]!);
  await wait("maker stats show both fills", async () => {
    const wallet = await anonymous.getMakerStats(walletMaker);
    const eoa = await anonymous.getMakerStats(makerEoa.address);
    return wallet.quotesFilled === 1 && eoa.quotesFilled === 1 ? { wallet, eoa } : null;
  });
  const position = await wait("taker position", async () => {
    const page = await anonymous.getPositions({ address: taker.address });
    const found = page.items.find((p) => p.marketId === ref.marketId);
    return found?.yesShares === "8" ? found : null;
  });
  assert.equal(position.marketState, "OPEN");

  // --- The worker stores the window root; a participant anchors it from its own wallet ------------
  const closed = await wait(
    "window root",
    async () => {
      const found = await anonymous.getForecastWindow({ windowId: window.windowId });
      return found.root ? found : null;
    },
    180_000,
  );
  assert.equal(closed.anchor, null);
  assert.deepEqual([...closed.leaves].sort(), answers.map((a) => a.leaf).sort());
  assert.equal(merkleRoot(closed.leaves as Hex[]), closed.root);
  for (const answer of answers) {
    const { proof } = await anonymous.getForecastProof({ windowId: window.windowId }, answer.leaf);
    assert.equal(verifyProof(proof as Hex[], closed.root as Hex, answer.leaf), true);
  }
  await write(keeper, d.shared.anchor, protocolAbi.anchor, "anchor", [closed.root]);
  const anchored = await wait("anchor visible", async () => {
    const found = await anonymous.getForecastWindow({ windowId: window.windowId });
    return found.anchor;
  });
  assert.equal(anchored.root, closed.root);
  assert.equal(anchored.by.toLowerCase(), keeper.address.toLowerCase());

  // --- Propose, finalize unchallenged, distribute fees, redeem -------------------------------------
  await alpha.waitForChainTime(closeAt);
  await requireRemaining(alpha, "proposal", proposalDeadline, PROPOSE_SECONDS);
  const proposed = await write(proposer, d.generation.resolution, protocolAbi.resolution, "propose", [
    marketId,
    0, // YES
    keccak256(toBytes("local-alpha-evidence")),
    "ipfs://local-alpha-evidence",
  ]);
  const challengeEnd = BigInt(events(proposed, protocolAbi.resolution, "Proposed")[0]!.args.challengeEnd);
  const proposal = await wait("market PROPOSED", async () => {
    const found = await anonymous.getMarket(ref);
    return found.market.state === "PROPOSED" ? found : null;
  });
  assert.equal(proposal.proposal?.outcome, "YES");
  await alpha.waitForChainTime(challengeEnd);
  await write(keeper, d.generation.resolution, protocolAbi.resolution, "finalizeUnchallenged", [marketId]);
  await wait("market FINAL", async () => (await anonymous.getMarket(ref)).market.state === "FINAL");
  const distributed = await write(keeper, markets, protocolAbi.markets, "distributeFees", [marketId]);
  const feesEvent = events(distributed, protocolAbi.markets, "FeesDistributed")[0]!.args;
  const redeemed = await write(taker, markets, protocolAbi.markets, "redeem", [marketId]);
  const redeemEvent = events(redeemed, protocolAbi.markets, "PositionRedeemed")[0]!.args;

  // --- What the API shows must match the chain ----------------------------------------------------
  const fees = await wait("fees in the API", async () => (await anonymous.getFees(ref)).fees);
  assert.equal(fees.poolMicros, String(feesEvent.amount));
  assert.ok(BigInt(fees.poolMicros) > 0n);
  assert.equal(fees.keeperTip, String(feesEvent.keeperTip));
  assert.equal(fees.keeper.toLowerCase(), keeper.address.toLowerCase());
  assert.equal(
    ["treasury", "creator", "resolution", "keeperTip", "jurors", "bounty"].reduce(
      (sum, name) => sum + BigInt((fees as Record<string, any>)[name]),
      0n,
    ),
    BigInt(fees.poolMicros),
  );
  // Each side of a fill reads its own part of it, and the fees of all sides are what the chain put in the pool.
  const fillsOf = async (address: string) => (await anonymous.getFills({ address })).items.filter((f) => f.marketId === ref.marketId);
  const taken = await fillsOf(taker.address);
  const made = [...(await fillsOf(walletMaker)), ...(await fillsOf(makerEoa.address))];
  assert.deepEqual(taken.map((f) => [f.role, f.side, f.quantity]), [["TAKER", "YES", "3"], ["TAKER", "YES", "5"]], "newest first");
  assert.deepEqual(made.map((f) => [f.role, f.side, f.quantity]), [["MAKER", "NO", "5"], ["MAKER", "NO", "3"]]);
  assert.ok(taken[0]!.filledAt >= taken[1]!.filledAt && taken[1]!.filledAt > 0);
  assert.equal([...taken, ...made].reduce((sum, f) => sum + BigInt(f.feeMicros), 0n), BigInt(fees.poolMicros));
  // And each account's own: a fee read from the wrong side would keep that sum.
  for (const address of [taker.address, walletMaker, makerEoa.address])
    assert.equal((await fillsOf(address)).reduce((sum, f) => sum + BigInt(f.feeMicros), 0n), await mread<bigint>("feesPaidBy", [marketId, address]), address);
  const final = await wait("FINAL market with distributed fees", async () => {
    const found = await anonymous.getMarket(ref);
    return found.market.feesDistributed ? found : null;
  });
  assert.equal(final.market.state, "FINAL");
  assert.equal(final.market.finalOutcome, "YES");
  const redeemedPosition = await wait("redemption in the API", async () => {
    const found = (await anonymous.getPositions({ address: taker.address })).items.find(
      (p) => p.marketId === ref.marketId,
    );
    return found && BigInt(found.redeemedPayoutMicros) > 0n ? found : null;
  });
  assert.equal(redeemedPosition.redeemedPayoutMicros, String(redeemEvent.payout));
  assert.equal(redeemedPosition.finalOutcome, "YES");
  assert.equal((await anonymous.getSuggestion(suggestionId)).status, "MARKET_CREATED");
  const consensus = (await anonymous.getConsensus(ref)).items.find((c) => c.windowId === window.windowId);
  assert.equal(consensus?.submissions, 2);
  assert.equal(consensus?.contaminated, false);

  // --- Rebuilding equals incremental indexing ------------------------------------------------------
  const indexed = await anonymous.getDeployment();
  const verification = await rebuildChainProjection(
    postgresProtocolIndexStore(alpha.indexerPool),
    d.deploymentId,
    { verify: true, workerId: "local-alpha-verify", reader: alpha.logReader },
  );
  assert.deepEqual(verification.differences, []);
  assert.ok(verification.eventCount > 0);
  assert.equal(indexed.index.stale, false);

  // --- The platform holds no key -------------------------------------------------------------------
  const actorSecrets = Object.values(accounts).map((a) => {
    const privateKey = (a as unknown as { getHdKey(): { privateKey: Uint8Array } }).getHdKey().privateKey;
    return toHex(privateKey).toLowerCase();
  });
  for (const name of ["api", "indexer", "worker"] as PlatformName[]) {
    const process = alpha.platform[name];
    assert.equal(process.exited(), false, name + " is still running");
    assert.doesNotThrow(() => assertNoRoleKeys(process.env), name + " configured environment");
    // The environment the kernel reports for the live process, where /proc exists.
    const live = await alpha.liveEnvironment(name);
    if (live) assert.doesNotThrow(() => assertNoRoleKeys(live), name + " live environment");
    for (const environment of [process.env, live ?? {}])
      for (const value of Object.values(environment))
        for (const secret of actorSecrets)
          assert.ok(!value.toLowerCase().includes(secret.slice(2)), name + " environment carries an actor key");
  }
  await assert.rejects(
    anonymous.createRfq({ marketId: ref.marketId, side: "YES", quantity: "1" }),
    (error: unknown) => error instanceof BlinkApiError && error.status === 401,
  );
}
