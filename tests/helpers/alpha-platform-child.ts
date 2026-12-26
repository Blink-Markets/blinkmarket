import { startAlphaPlatform } from "../../scripts/alpha/platform.ts";

// Starts the postgres platform and keeps it up: the process that tests/alpha/local-alpha.test.ts
// interrupts. It does nothing about signals itself, as the platform's callers do not. The one line it
// prints, once the platform is ready, names the platform's processes.
const platform = await startAlphaPlatform({ backend: "postgres" });
console.log(JSON.stringify({ pids: Object.values(platform.processes).map((p) => p.pid) }));
setInterval(() => undefined, 2 ** 30);
