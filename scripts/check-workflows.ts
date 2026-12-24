import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// actionlint over .github/workflows, from its release archive pinned by version and SHA-256, so
// that nothing has to be installed on the machine. tests/workflow-lint.test.ts runs it.

export const version = "1.7.12";

/** SHA-256 of the release archive, by `<platform>_<arch>` as the release names them. */
export const archives: Record<string, string> = {
  darwin_amd64: "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
  darwin_arm64: "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
  linux_amd64: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
  linux_arm64: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
};

const root = fileURLToPath(new URL("..", import.meta.url));

export function verifyArchive(bytes: Uint8Array, expected: string): void {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`actionlint archive has SHA-256 ${actual}, expected ${expected}`);
}

/** The pinned binary, downloaded once into node_modules/.cache. Throws where it cannot be had. */
export function actionlint(): string {
  const platform = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
  const expected = archives[platform];
  if (expected === undefined) throw new Error(`no pinned actionlint archive for ${platform}`);
  const cache = join(root, "node_modules", ".cache", "actionlint");
  const binary = join(cache, `${version}-${platform}`, "actionlint");
  if (existsSync(binary)) return binary;
  mkdirSync(cache, { recursive: true });
  // A new, empty directory: nothing already there can take part in unpacking a download.
  const staging = mkdtempSync(join(cache, "download-"));
  try {
    const archive = join(staging, "actionlint.tar.gz");
    const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/actionlint_${version}_${platform}.tar.gz`;
    // curl, because it honours the proxy settings of the environment.
    execFileSync("curl", ["-sSfL", "--max-time", "120", "-o", archive, url], { stdio: ["ignore", "ignore", "pipe"] });
    verifyArchive(readFileSync(archive), expected);
    const unpacked = join(staging, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", archive, "-C", unpacked, "actionlint"]);
    mkdirSync(join(cache, `${version}-${platform}`), { recursive: true });
    renameSync(join(unpacked, "actionlint"), binary);
    return binary;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** What actionlint reports for `files`; empty when it is satisfied. */
export function lintWorkflows(binary: string, files: readonly string[], cwd = root): string {
  // shellcheck and pyflakes would be used only where the machine happens to have them, so the same
  // commit would pass on one machine and fail on another.
  const result = spawnSync(binary, ["-no-color", "-oneline", "-shellcheck=", "-pyflakes=", ...files], {
    cwd,
    encoding: "utf8",
  });
  if (result.status === 0) return "";
  if (result.status === 1) return result.stdout.trim();
  throw new Error(`actionlint did not run: ${result.error?.message ?? result.stderr}`);
}
