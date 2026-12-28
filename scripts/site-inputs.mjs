// The inputs of `pnpm build:pages`, the one list the Pages workflow (.github/workflows/pages.yml) uses to decide whether
// the site changed since its last deploy tag. Usage: git diff --name-only <baseline> <sha> | node scripts/site-inputs.mjs
// prints "true" when any changed path is a site input, else "false". Keep it conservative: an extra path costs one
// redundant deploy and tag, a missing one ships a stale site.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Directories: everything under them.
const DIRECTORIES = [
  "apps/web/", // pages, content/docs, lib, components, public (video), scripts, next config and package.json
  "packages/schemas/", // the only workspace package the web imports (@blink/schemas); it has no workspace dependencies
];

// Single files: the install and toolchain pins, and the export check that gates the deploy.
const FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".nvmrc",
  "scripts/check-pages-export.mjs",
  "scripts/site-inputs.mjs",
]);

// apps/web/scripts/copy-deployments.ts publishes these (manifest.template.json does not end in .manifest.json).
const MANIFEST = /^deployments\/base-sepolia\/[^/]+\.manifest\.json$/;

export function isSiteChange(paths) {
  return paths.some(
    (path) =>
      FILES.has(path) ||
      MANIFEST.test(path) ||
      DIRECTORIES.some((directory) => path.startsWith(directory)),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readFileSync(0, "utf8").split("\n").filter(Boolean);
  console.log(String(isSiteChange(paths)));
}
