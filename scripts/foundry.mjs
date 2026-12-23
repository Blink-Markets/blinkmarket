import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
export function foundryBinary(tool) {
  if (!["forge", "anvil"].includes(tool))
    throw new Error("Unknown Foundry tool");
  const require = createRequire(import.meta.url);
  const local = createRequire(
    require.resolve(`@foundry-rs/${tool}/package.json`),
  );
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  return local.resolve(
    `@foundry-rs/${tool}-${process.platform}-${arch}/bin/${tool}${process.platform === "win32" ? ".exe" : ""}`,
  );
}
/**
 * Anvil writes the states of past blocks to disk once it holds a few hundred of them, and does not
 * remove them when it stops. Whoever starts a node gives it a folder of its own with these
 * arguments, and discards the folder once the node is gone.
 */
export function anvilStateFolder() {
  const path = mkdtempSync(join(tmpdir(), "blink-anvil-"));
  return {
    args: ["--cache-path", path],
    // A node that was just killed may still be finishing a write.
    discard: () =>
      rmSync(path, { recursive: true, force: true, maxRetries: 5 }),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [tool, ...args] = process.argv.slice(2);
  const binary = foundryBinary(tool);
  // A cache path of the caller's own is theirs to keep.
  const state =
    tool === "anvil" &&
    !args.some((arg) => arg.split("=")[0] === "--cache-path")
      ? anvilStateFolder()
      : undefined;
  if (state) process.once("exit", state.discard);
  const child = spawn(binary, [...(state?.args ?? []), ...args], {
    stdio: "inherit",
  });
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"])
    process.on(signal, () => child.kill(signal));
}
