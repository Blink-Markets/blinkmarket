// What a started node leaves on disk once it, or the process that started it, is gone. Anvil writes the states of past
// blocks to disk once it holds a few hundred of them, into a folder named `anvil-state-*` under `~/.foundry` or under
// `--cache-path`, and leaves it there when it stops. Every process here gets a home and a temporary directory of its
// own, so that whatever its node writes is found and nothing else is.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, numberToHex } from "viem";

const HELPER = new URL("../helpers/anvil.ts", import.meta.url).href;
const WRAPPER = fileURLToPath(new URL("../../scripts/foundry.mjs", import.meta.url));
const BLOCKS = 600;

/** Starts a node with the helper, has it write states, and then ends the way `argv[1]` says. */
const HARNESS = `
import { startAnvil } from ${JSON.stringify(HELPER)};
const end = process.argv[1];
// Before the node, and with "once": that listener is gone by the time it has run, so the helper must look first.
let anvil;
if (end === "own-handler")
  process.once("SIGTERM", async () => {
    console.log("CHAIN " + (await anvil.publicClient.getChainId()));
    await anvil.stop();
    process.exit(0);
  });
anvil = await startAnvil();
await anvil.mine(${BLOCKS});
// The oldest states are the ones on disk by now: the node still has to serve them.
await anvil.publicClient.getBalance({ address: anvil.accounts.admin.address, blockNumber: 1n });
console.log("READY " + anvil.url);
process.stdin.once("data", async () => {
  if (end === "stop") {
    await anvil.stop();
    console.log("STOPPED");
    process.stdin.once("data", () => process.exit(0));
  } else if (end === "exit") process.exit(0);
  else if (end === "throw") throw new Error("thrown with the node still up");
});
`;

/** The `anvil-state-*` folders and the helper's own folders under `root`, and the state files in them. */
async function onDisk(root: string): Promise<{ folders: string[]; files: number }> {
  const paths = await readdir(root, { recursive: true });
  return {
    folders: paths.filter((path) => /^(anvil-state|blink-anvil)-/.test(basename(path))),
    files: paths.filter((path) => /(^|[\\/])anvil-state-[^\\/]*[\\/]/.test(path)).length,
  };
}

interface Run {
  readonly root: string;
  readonly child: ChildProcessWithoutNullStreams;
  /** The next line the child prints that starts with `word`, without it. */
  line(word: string): Promise<string>;
  readonly exited: Promise<number | NodeJS.Signals | null>;
}

async function sandboxed<T>(args: readonly string[], body: (run: Run) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "blink-leftovers-"));
  const home = join(root, "home");
  const temp = join(root, "tmp");
  await mkdir(home);
  await mkdir(temp);
  // A process group of its own, so that a failing test can take down the node with the process that started it.
  const child = spawn(process.execPath, args, { detached: true, env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp } });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<number | NodeJS.Signals | null>((resolve) => child.once("exit", (status, signal) => resolve(status ?? signal)));
  try {
    return await body({
      root,
      child,
      exited,
      async line(word) {
        for (;;) {
          const next = await lines.next();
          assert.ok(!next.done, `the process ended without printing ${word}\n${stderr}`);
          if (next.value.startsWith(word)) return next.value.slice(word.length).trim();
        }
      },
    });
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}

const harness = (end: string) => ["--import", "tsx", "--input-type=module", "--eval", HARNESS, end];
const nothing = { folders: [], files: 0 };

const reachable = (url: string) =>
  createPublicClient({ transport: http(url, { retryCount: 0 }) })
    .getChainId()
    .then(
      () => true,
      () => false,
    );

/** Resolves once nothing answers at `url`: the node dies a moment after the process that killed it. */
async function gone(url: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; await reachable(url); await delay(20)) assert.ok(Date.now() < deadline, `a node is still up at ${url}`);
}

test("a stopped node leaves nothing on disk", { timeout: 60_000 }, async () => {
  await sandboxed(harness("stop"), async (run) => {
    const url = await run.line("READY");
    assert.ok((await onDisk(run.root)).files > 0, "the node wrote states while it ran");
    run.child.stdin.write("go\n");
    await run.line("STOPPED");
    // The process is still up: `stop` alone has to have removed them.
    assert.deepEqual(await onDisk(run.root), nothing);
    await gone(url);
    run.child.stdin.write("go\n");
    assert.equal(await run.exited, 0);
  });
});

for (const [end, how, status] of [
  ["exit", "exits", 0],
  ["throw", "dies of an uncaught error", 1],
  ["SIGINT", "is interrupted", "SIGINT"],
  ["SIGTERM", "is terminated", "SIGTERM"],
] as const)
  test(`a node still up when its process ${how} is killed and leaves nothing on disk`, { timeout: 60_000 }, async () => {
    await sandboxed(harness(end), async (run) => {
      const url = await run.line("READY");
      assert.ok((await onDisk(run.root)).files > 0, "the node wrote states while it ran");
      if (end === "SIGINT" || end === "SIGTERM") run.child.kill(end);
      else run.child.stdin.write("go\n");
      assert.equal(await run.exited, status, "the process ends as it would without a node");
      await gone(url);
      assert.deepEqual(await onDisk(run.root), nothing);
    });
  });

test("a process with its own signal handler keeps its node until it stops it", { timeout: 60_000 }, async () => {
  await sandboxed(harness("own-handler"), async (run) => {
    const url = await run.line("READY");
    run.child.kill("SIGTERM");
    assert.equal(await run.line("CHAIN"), "84532", "the node is up while the handler runs");
    assert.equal(await run.exited, 0);
    await gone(url);
    assert.deepEqual(await onDisk(run.root), nothing);
  });
});

test("anvil run through scripts/foundry.mjs leaves nothing on disk", { timeout: 60_000 }, async () => {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r, j) => probe.close((e) => (e ? j(e) : r())));
  await sandboxed([WRAPPER, "anvil", "--port", String(port)], async (run) => {
    await run.line("Listening on");
    const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) });
    await client.request({ method: "anvil_mine" as never, params: [numberToHex(BLOCKS)] as never });
    assert.ok((await onDisk(run.root)).files > 0, "the node wrote states while it ran");
    run.child.kill("SIGTERM");
    assert.equal(await run.exited, 0);
    assert.deepEqual(await onDisk(run.root), nothing);
  });
});
