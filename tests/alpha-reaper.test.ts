import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startAlphaPlatform, waitFor } from "../scripts/alpha/platform.ts";
import { receive, type ReaperState } from "../scripts/alpha/reaper-messages.ts";

// What the reaper of the local alpha (scripts/alpha/reaper.ts) accepts. Against a real server:
// tests/helpers/alpha-platform-interrupts.ts.

const planFor = (suffix: string) => ({
  adminUrl: "postgresql://admin@127.0.0.1:5432/postgres",
  database: "blink_alpha_" + suffix,
  roles: ["api", "indexer", "worker", "deploy"].map((role) => `alpha_${role}_${suffix}`),
  specDirectory: "/tmp/blink-alpha-specs-" + suffix,
  controlApplication: "blink-alpha-control-" + suffix,
});
const suffix = "0123456789abcdef";
const plan = planFor(suffix);
const empty = (): ReaperState => ({ services: new Set(), done: false });
const send = (state: ReaperState, message: unknown) => receive(state, JSON.stringify(message));

test("the reaper takes the plan, follows the services that are up, and is disarmed by done", () => {
  const state = empty();
  for (const message of [plan, { controlBackend: 4321 }, { started: 11 }, { started: 12 }, { exited: 11 }])
    assert.ok(send(state, message));
  assert.deepEqual(state.plan, plan);
  assert.equal(state.controlBackend, 4321);
  assert.deepEqual([...state.services], [12], "a service that ended is no longer killed: its pid can be reused");
  assert.equal(state.done, false);
  assert.ok(send(state, "done"));
  assert.equal(state.done, true);
});

test("a message the reaper does not understand is refused and leaves the plan as it was", () => {
  const state = empty();
  assert.ok(send(state, plan));
  assert.ok(send(state, { started: 11 }));
  // Complete and well formed: refused only because there is a plan already.
  const another = planFor("f".repeat(16));
  assert.ok(send(empty(), another));
  // {} is what {started: undefined} becomes on the way.
  for (const message of [{}, { started: undefined }, { started: 0 }, { started: -11 }, { exited: "11" }, null, 7, "gone", another])
    assert.equal(send(state, message), false, JSON.stringify(message));
  assert.equal(receive(state, '{"started":'), false, "a line that was cut off");
  assert.deepEqual(state, { plan, services: new Set([11]), done: false });
});

test("a second database session is refused: the first one is the one to wait for", () => {
  const state = empty();
  assert.ok(send(state, { controlBackend: 4321 }));
  assert.equal(send(state, { controlBackend: 4322 }), false);
  assert.equal(state.controlBackend, 4321);
});

test("only a plan with the names the platform generates and a server to connect to is accepted", () => {
  const wrong: Record<string, unknown>[] = [
    { controlApplication: undefined },
    { controlApplication: "psql" },
    { controlApplication: "blink-alpha-control-" + "f".repeat(16) },
    { database: undefined },
    { database: "postgres" },
    { database: 'blink_alpha_0123456789abcdef"; DROP DATABASE postgres; --' },
    { adminUrl: undefined },
    { adminUrl: "" },
    { adminUrl: "postgres" },
    { roles: undefined },
    { roles: ["postgres"] },
    { roles: [] },
    { roles: plan.roles.slice(0, 1) },
    { roles: planFor("f".repeat(16)).roles },
    { specDirectory: "/tmp" },
    { specDirectory: "blink-alpha-specs-" + suffix },
  ];
  for (const change of wrong) {
    const state = empty();
    assert.equal(send(state, { ...plan, ...change }), false, JSON.stringify(change));
    assert.equal(state.plan, undefined);
  }
});

test("the platform refuses, before it creates anything, a plan its reaper would refuse", async () => {
  // Nothing listens there: a platform that went on would fail on the connection instead.
  await assert.rejects(
    startAlphaPlatform({ backend: "postgres", adminUrl: "POSTGRES://admin@127.0.0.1:1/postgres" }),
    /LOCAL_ALPHA_PLAN_REFUSED/,
  );
});

/** scripts/alpha/reaper.ts itself. */
function startRealReaper() {
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/alpha/reaper.ts"], { stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  let logged = "";
  child.stdout.on("data", (chunk) => (said += String(chunk)));
  child.stderr.on("data", (chunk) => (logged += String(chunk)));
  return {
    child,
    // Listened for from the start: a reaper that already ended would otherwise be waited for forever.
    closed: once(child, "close"),
    write: (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n"),
    said: () => said,
    logged: () => logged,
  };
}

/** A server that only counts who connects to it: a platform that went past its reaper would be counted. */
async function countingServer() {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    adminUrl: `postgresql://admin@127.0.0.1:${port}/postgres`,
    connections: () => connections,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("the reaper answers accepted for a plan it takes, and only then", { timeout: 60_000 }, async () => {
  const refusing = startRealReaper();
  refusing.write({ ...plan, roles: [] });
  refusing.child.stdin.end();
  await refusing.closed;
  assert.equal(refusing.said(), "refused\n");

  const accepting = startRealReaper();
  accepting.write(plan);
  accepting.write("done");
  accepting.child.stdin.end();
  await accepting.closed;
  assert.equal(accepting.said(), "accepted\n");
  assert.equal(accepting.child.exitCode, 0);
});

test("a reaper whose platform is gone before reading its answer still cleans up", { timeout: 60_000 }, async () => {
  const server = await countingServer();
  const temporary = await mkdtemp(join(tmpdir(), "blink-reaper-"));
  try {
    const own = { ...plan, adminUrl: server.adminUrl, specDirectory: join(temporary, "blink-alpha-specs-" + suffix) };
    await mkdir(own.specDirectory);
    const reaper = startRealReaper();
    reaper.child.stdout.destroy();
    reaper.write(own);
    reaper.write("not a message");
    await waitFor("the reaper to have read the plan", () => reaper.logged().includes("REFUSED"), 30_000, 20);
    reaper.child.stdin.end();
    await reaper.closed;
    assert.equal(existsSync(own.specDirectory), false, reaper.logged());
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await server.close();
  }
});

for (const [fault, program, code] of [
  ["exits while loading", "process.exit(3);", "EXITED"],
  ["never answers", "process.stdin.resume();", "TIMEOUT"],
  ["refuses the plan", 'process.stdout.write("refused\\n"); process.stdin.resume();', "REFUSED"],
] as const)
  test(`a reaper that ${fault} stops the platform before it connects`, { timeout: 60_000 }, async () => {
    const server = await countingServer();
    const temporary = await mkdtemp(join(tmpdir(), "blink-reaper-"));
    try {
      const entry = join(temporary, "reaper.mjs");
      await writeFile(entry, program);
      await assert.rejects(
        startAlphaPlatform({
          backend: "postgres",
          adminUrl: server.adminUrl,
          reaperProcess: { entry, readyTimeoutMs: code === "TIMEOUT" ? 500 : 30_000 },
        }),
        { message: "LOCAL_ALPHA_REAPER_" + code },
      );
      assert.equal(server.connections(), 0);
    } finally {
      await rm(temporary, { recursive: true, force: true });
      await server.close();
    }
  });
