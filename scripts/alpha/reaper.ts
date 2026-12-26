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
// about to create, then its database session, each service process it starts or sees end, and "done"
// after its own stop. This process answers on stdout, once, "accepted" for the plan (or "refused"):
// platform.ts creates nothing before that. The pipe closes when that process ends, however it ends; without "done", everything is removed here.

const SESSION_END_TIMEOUT_MS = Number(process.argv[2] ?? 30_000);

// The platform can be gone before it reads the answer: that must not end this process.
process.stdout.on("error", () => undefined);

const state: ReaperState = { services: new Set(), done: false };
for await (const line of createInterface({ input: process.stdin })) {
  const planned = state.plan !== undefined;
  // Not the line itself: a plan carries the database password.
  if (!receive(state, line)) {
    console.error("LOCAL_ALPHA_REAPER_MESSAGE_REFUSED");
    if (!planned) process.stdout.write("refused\n");
  } else if (!planned && state.plan) process.stdout.write("accepted\n");
}
if (state.plan && !state.done) await reap(state.plan, state);

async function reap(
  { adminUrl, database, roles, specDirectory, controlApplication }: ReaperPlan,
  { services, controlBackend }: ReaperState,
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
  // The server finishes a CREATE whose client is gone: a DROP before that would find nothing. A
  // session that does not end by itself is ended, so that nothing is created after the drops. A pid
  // can have been given to another session since: only the one that says it is the platform's counts.
  const platformSession = "FROM pg_stat_activity WHERE pid = $1 AND application_name = $2";
  const identity = [controlBackend, controlApplication];
  const ended = async () => {
    const deadline = Date.now() + SESSION_END_TIMEOUT_MS;
    while ((await admin.query("SELECT 1 " + platformSession, identity)).rowCount) {
      if (Date.now() > deadline) return false;
      await delay(50);
    }
    return true;
  };
  // Without a session, the platform ended before it could send a CREATE.
  if (controlBackend !== undefined)
    await attempt("control session", async () => {
      if (await ended()) return;
      await admin.query("SELECT pg_terminate_backend(pid) " + platformSession, identity);
      if (!(await ended())) throw new Error("still open after it was terminated");
    });
  await attempt("drop database", () => admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`));
  for (const role of roles) await attempt("drop role " + role, () => admin.query(`DROP ROLE IF EXISTS "${role}"`));
  await attempt("close", () => admin.end());
}
