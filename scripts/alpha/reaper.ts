import { rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { receive, type ReaperPlan, type ReaperState } from "./reaper-messages.ts";

// Removes what a postgres platform (platform.ts) created if its process ends without having stopped
// it. That process cannot do this itself: a signal ends it at once, a SIGKILL cannot be handled, and
// a test runner that is interrupted calls process.exit() without running the caller's cleanup, where
// nothing asynchronous runs any more. So platform.ts starts this process, in a process group of its
// own (a Ctrl-C does not reach it), and writes to its stdin, one JSON value per line: what it is
// about to create, then each service process it starts or sees end, and "done" after its own stop.
// The pipe closes when that process ends, however it ends; without "done", everything is removed here.

const SESSION_END_TIMEOUT_MS = 30_000;

const state: ReaperState = { services: new Set(), done: false };
for await (const line of createInterface({ input: process.stdin }))
  // Not the line itself: a plan carries the database password.
  if (!receive(state, line)) console.error("LOCAL_ALPHA_REAPER_MESSAGE_REFUSED");
if (state.plan && !state.done) await reap(state.plan, state.services);

async function reap(
  { adminUrl, database, roles, specDirectory, controlBackend }: ReaperPlan,
  services: ReadonlySet<number>,
) {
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
