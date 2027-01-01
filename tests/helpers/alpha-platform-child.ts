import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { startAlphaPlatform } from "../../scripts/alpha/platform.ts";
import type { ReaperPlan } from "../../scripts/alpha/reaper-messages.ts";

// Starts the postgres platform and keeps it up: the process that tests/helpers/alpha-platform-interrupts.ts
// interrupts. It does nothing about signals itself, as the platform's callers do not. It prints one
// JSON value per line: everything the platform tells its reaper (so that the test knows exactly what
// is this platform's), without the server's password; after the plan and after its database session,
// how many of the things the plan names exist already; then {"ready": pids}. A line on stdin makes it stop the
// platform, print {"stopped": true} and stay.
const print = (value: unknown) => console.log(JSON.stringify(value));
// Asked synchronously, in a process of its own: the platform sends its first CREATE only after the
// observer has returned, so this is the state at the moment the reaper was told.
const query = `const pg = require("pg");
const admin = new pg.Client({ connectionString: process.env.TEST_POSTGRES_ADMIN_URL });
const [database, roles] = JSON.parse(process.argv[1]);
admin.connect()
  .then(() => admin.query("SELECT 1 FROM pg_database WHERE datname = $1 UNION ALL SELECT 1 FROM pg_roles WHERE rolname = ANY($2)", [database, roles]))
  .then((result) => { process.stdout.write(String(result.rowCount)); return admin.end(); });`;
function existingAt({ database, roles, specDirectory }: ReaperPlan) {
  const asked = spawnSync(process.execPath, ["-e", query, JSON.stringify([database, roles])], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  // No number when the question failed, which no test takes for none.
  return asked.status === 0 ? Number(asked.stdout) + Number(existsSync(specDirectory)) : null;
}

let plan: ReaperPlan | undefined;
const platform = await startAlphaPlatform({
  backend: "postgres",
  reaperObserver: (message) => {
    if (typeof message === "object" && "adminUrl" in message) {
      plan = message;
      print({ ...message, adminUrl: undefined });
      return print({ existingAtPlan: existingAt(plan) });
    }
    print(message);
    if (typeof message === "object" && "controlBackend" in message) print({ existingAtSession: plan && existingAt(plan) });
  },
});
process.stdin.once("data", async () => {
  await platform.stop();
  print({ stopped: true });
});
print({ ready: Object.values(platform.processes).map((p) => p.pid) });
setInterval(() => undefined, 2 ** 30);
