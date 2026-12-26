import { rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

// Removes what a postgres platform (platform.ts) created if its process ends without having stopped
// it. That process cannot do this itself: a signal ends it at once, a SIGKILL cannot be handled, and
// a test runner that is interrupted calls process.exit() without running the caller's cleanup, where
// nothing asynchronous runs any more. So platform.ts starts this process, in a process group of its
// own (a Ctrl-C does not reach it), and writes to its stdin, one JSON value per line: what it is
// about to create, then each service process it starts or sees end, and "done" after its own stop.
// The pipe closes when that process ends, however it ends; without "done", everything is removed here.

export interface ReaperPlan {
  adminUrl: string;
  database: string;
  roles: string[];
  specDirectory: string;
  /** The server session that runs the platform's CREATE statements. */
  controlBackend: number;
}
export type ReaperMessage = ReaperPlan | { started: number } | { exited: number } | "done";

const SESSION_END_TIMEOUT_MS = 30_000;

let plan: ReaperPlan | undefined;
const services = new Set<number>();
let done = false;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line) as ReaperMessage;
  if (message === "done") done = true;
  else if ("started" in message) services.add(message.started);
  else if ("exited" in message) services.delete(message.exited);
  else plan = message;
}
if (plan && !done) await reap(plan);

async function reap({ adminUrl, database, roles, specDirectory, controlBackend }: ReaperPlan) {
  const attempt = async (what: string, step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      console.error(`LOCAL_ALPHA_REAPER_FAILED: ${what}: ${String(error)}`);
      process.exitCode = 1;
    }
  };
  for (const pid of services)
    await attempt("process " + pid, () => {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    });
  await attempt("spec directory", () => rm(specDirectory, { recursive: true, force: true }));
  const admin = new pg.Client({ connectionString: adminUrl });
  await attempt("connect", () => admin.connect());
  // The server finishes a CREATE whose client is gone: a DROP before that would find nothing.
  await attempt("control session", async () => {
    const deadline = Date.now() + SESSION_END_TIMEOUT_MS;
    while ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [controlBackend])).rowCount) {
      if (Date.now() > deadline) throw new Error("still open");
      await delay(50);
    }
  });
  await attempt("drop database", () => admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`));
  for (const role of roles) await attempt("drop role " + role, () => admin.query(`DROP ROLE IF EXISTS "${role}"`));
  await attempt("close", () => admin.end());
}
