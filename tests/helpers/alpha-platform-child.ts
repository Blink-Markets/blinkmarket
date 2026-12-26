import { startAlphaPlatform } from "../../scripts/alpha/platform.ts";

// Starts the postgres platform and keeps it up: the process that tests/alpha/local-alpha.test.ts
// interrupts. It does nothing about signals itself, as the platform's callers do not. It prints one
// JSON value per line: everything the platform tells its reaper (so that the test knows exactly what
// is this platform's), without the server's password, then {"ready": pids}. A line on stdin makes it
// stop the platform, print {"stopped": true} and stay.
const print = (value: unknown) => console.log(JSON.stringify(value));
const platform = await startAlphaPlatform({
  backend: "postgres",
  reaperObserver: (message) =>
    print(typeof message === "object" && "adminUrl" in message ? { ...message, adminUrl: undefined } : message),
});
process.stdin.once("data", async () => {
  await platform.stop();
  print({ stopped: true });
});
print({ ready: Object.values(platform.processes).map((p) => p.pid) });
setInterval(() => undefined, 2 ** 30);
