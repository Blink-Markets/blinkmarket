import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { waitFor } from "../../../scripts/alpha/platform.ts";

// The real website build of apps/web, served by `next start` and reading the API at `apiUrl`.

const repository = fileURLToPath(new URL("../../..", import.meta.url));

/** A free port that stays bound until `release`, which the site server's start calls. */
export async function reservePort() {
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const { port } = holder.address() as AddressInfo;
  let released: Promise<void> | undefined;
  return {
    port,
    release: () =>
      (released ??= new Promise<void>((resolve, reject) => holder.close((e) => (e ? reject(e) : resolve())))),
  };
}

/** A command in its own process group, so that stopping it stops everything it started. */
function startGroup(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const keep = (chunk: Buffer) => (output = (output + String(chunk)).slice(-4000));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const kill = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  process.once("exit", kill);
  let running = true;
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      running = false;
      process.off("exit", kill);
      resolve(code);
    });
  });
  return {
    exited,
    running: () => running,
    output: () => output,
    async stop() {
      if (running) kill();
      await exited;
    },
  };
}

/**
 * Resolves once the server this process started answers `url`, and throws if it exits first or the
 * answer is not there by `deadline`. `now` is the clock the deadline is read on.
 */
export async function awaitSite(
  server: { running(): boolean; output(): string },
  url: string,
  deadline: number,
  now: () => number = Date.now,
) {
  const answer = await waitFor(
    "the website to answer",
    async () => {
      if (!server.running()) return "exited";
      // Next prints this once its own server holds the port. An answer before it is another
      // process's: it took the port, and `next start` is about to fail on it.
      if (!server.output().includes("Ready in ")) return false;
      const left = deadline - now();
      if (left <= 0) return "late";
      const { ok } = await fetch(url, { signal: AbortSignal.timeout(Math.min(5000, left)) });
      return ok && (now() < deadline ? "ready" : "late");
    },
    Math.max(0, Math.min(60_000, deadline - now())),
  );
  if (answer === "exited") throw new Error("next start exited");
  if (answer === "late") throw new Error("the website answered after its deadline");
}

/**
 * Builds the site for `apiUrl` (Next puts the address into the bundle) and serves it on the reserved
 * port, all before `deadline` (a `Date.now()` time). Past it, what was started is stopped and this
 * throws, so that the caller still runs its own cleanup: a Playwright fixture that times out during
 * its setup never reaches its `finally`.
 */
export async function startSite(apiUrl: string, reserved: Pick<Awaited<ReturnType<typeof reservePort>>, "port" | "release">, deadline: number) {
  const { port } = reserved;
  const env: NodeJS.ProcessEnv = { ...process.env, NEXT_PUBLIC_BLINK_API_URL: apiUrl, NEXT_TELEMETRY_DISABLED: "1" };
  delete env["NEXT_PUBLIC_BASE_PATH"];
  delete env["BLINK_PAGES"];
  const build = startGroup("pnpm", ["--filter", "@blink/web", "build"], repository, env);
  const expiry = new AbortController();
  const code = await Promise.race([
    build.exited,
    delay(Math.max(0, deadline - Date.now()), "expired" as const, { signal: expiry.signal }),
  ]).finally(() => expiry.abort());
  if (code === "expired") {
    await build.stop();
    throw new Error("the website build did not finish before its deadline\n" + build.output());
  }
  if (code !== 0) throw new Error("the website build failed\n" + build.output());

  const url = `http://127.0.0.1:${port}`;
  await reserved.release();
  // Started without pnpm in between, so that the server is this process's own child and is reaped here.
  const web = join(repository, "apps/web");
  const server = startGroup(
    process.execPath,
    [join(web, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)],
    web,
    env,
  );
  try {
    await awaitSite(server, url + "/markets", deadline);
  } catch (error) {
    await server.stop();
    throw new Error(String(error) + "\n" + server.output());
  }
  return { url, stop: () => server.stop() };
}
