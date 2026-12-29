// Not a style pass: only the rules below, only for tests/, each about a test that can pass without
// having checked anything. `pnpm lint` (scripts/check-lint.ts) holds the existing violations.
// "warn" observes (docs/VERIFICATION.md): it is reported and fails nothing.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { includeIgnoreFile } from "eslint/config";
import tseslint from "typescript-eslint";
import blink, { observing } from "./scripts/check-eslint-rules.mjs";

const rootDir = dirname(fileURLToPath(import.meta.url));

// node:test's registration calls return promises that the runner itself waits for.
const nodeTestCalls = ["test", "it", "describe", "suite", "before", "after", "beforeEach", "afterEach"];

export default tseslint.config(
  // What git ignores is not the repository's: Playwright's report and results, scratch folders.
  includeIgnoreFile(join(rootDir, ".gitignore")),
  {
    files: ["tests/**/*.{ts,mts,cts,tsx,js,mjs,cjs}"],
    plugins: { "@typescript-eslint": tseslint.plugin, blink },
    // No `eslint-disable` comments: an exception is an entry in scripts/check-lint.ts, with its reason.
    linterOptions: { noInlineConfig: true },
    languageOptions: { parser: tseslint.parser },
    rules: Object.fromEntries(
      Object.keys(blink.rules).map((name) => [`blink/${name}`, observing.includes(`blink/${name}`) ? "warn" : "error"]),
    ),
  },
  // The two rules that need types run on the files tsconfig.json includes.
  {
    files: ["tests/**/*.ts"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: rootDir } },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        // `void` would let an assertion run with nobody waiting for it.
        { ignoreVoid: false, allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: nodeTestCalls }] },
      ],
      "@typescript-eslint/await-thenable": "error",
    },
  },
  // Helpers own the set-up of the environment.
  { files: ["tests/helpers/**"], rules: { "blink/no-env-write": "off" } },
);
