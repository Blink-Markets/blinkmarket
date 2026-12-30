/**
 * How a platform that is interrupted or stopped is cleaned up by its reaper (scripts/alpha). These
 * tests need no market and no clock, so this file also runs on its own:
 * `node --import tsx --test tests/helpers/alpha-platform-interrupts.ts`. The alpha-local suite
 * (tests/alpha/local-alpha.test.ts) imports it, so `pnpm alpha:local` runs both, one after the other:
 * the platform's worker port is fixed.
 */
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
import { isReaperPlan, type ReaperPlan } from "../../scripts/alpha/reaper-messages.ts";
import { waitFor } from "../../scripts/local-alpha.ts";

const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL;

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

/** The platform in a process of its own (./alpha-platform-child.ts). */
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
    ["--import", "tsx", fileURLToPath(new URL("./alpha-platform-child.ts", import.meta.url))],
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
