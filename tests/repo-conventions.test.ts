import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  brokenReferences,
  deadOwnerPatterns,
  gitIgnored,
  pathsInProse,
  type PathKind,
  type Repo,
} from "../scripts/check-doc-paths.ts";
import { chineseLines, hanPattern } from "../scripts/check-english.ts";
import { judge, type Mode } from "../scripts/check-observe.ts";
import { findBrowserTests, projectsOf } from "../scripts/check-own-size.ts";
import {
  compareWithAllowlist,
  findFocusAndSkips,
  findWaitsAndRetries,
  type Allowed,
  type FocusKind,
  type WaitKind,
} from "../scripts/check-test-hygiene.ts";
import { checks as reliabilityChecks } from "../scripts/reliability-checks.mjs";
import browserConfig from "./browser/playwright.config.ts";
import { actions, shapeOfStep, workflowFiles, type Job, type Step, type Workflow } from "./helpers/ci-workflow.ts";

// Conventions that AGENTS.md and CONTRIBUTING.md used to state only in prose. Each test names the
// rule it enforces, so a failure explains what to change.

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((path) => path !== "" && existsSync(path));

const readText = (path: string): string => readFileSync(path, "utf8");

// --- The runner of the tests -----------------------------------------------------------------

// A test option in NODE_OPTIONS (pnpm's `nodeOptions`, or a write to $GITHUB_ENV) can skip tests
// and exit 0, this file's too. So this is not a test: it fails while the file loads. Node reads
// `_` as `-` and drops quotes; of its --test options, only the reporter ones cannot hide a test.
// A preload (--require, --import) is not seen here, since editors and debuggers set one, and
// neither is NODE_TEST_CONTEXT, or a shard that leaves this file out, under which it never loads: CI
// removes both variables.
const nodeOptions = (process.env.NODE_OPTIONS ?? "").replace(/["\\]/g, "").replace(/_/g, "-");
const testOption = /--test-(?!reporter)[a-z-]*/.exec(nodeOptions)?.[0];
assert.equal(testOption, undefined, `NODE_OPTIONS holds ${testOption}, so tests can be skipped and pass: unset it`);

// Here and not in tests/ci-workflow.test.ts: CI runs this file with `node`, outside pnpm, so no
// pnpm setting reaches it. Several change what a job runs: `nodeOptions: --test-only` lets a failing
// test file exit 0, `scriptShell: /bin/true` passes every `pnpm <script>`, and others
// (`shellEmulator`, `pnpmfile`, `overrides`, ...) change the shell or the code under test. So the
// settings are listed, and a pnpmfile, which pnpm loads by its name alone, is not there.
test("pnpm-workspace.yaml holds only the listed settings, has an owner, and no pnpmfile is beside it", () => {
  const settings = parse(readText("pnpm-workspace.yaml")) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(settings).sort(),
    ["allowBuilds", "packages"],
    "a pnpm setting can change how node and the tests run: if this one does not, add it to this list in tests/repo-conventions.test.ts",
  );
  assert.match(
    readText(".github/CODEOWNERS"),
    /^\/pnpm-workspace\.yaml +@\S+/m,
    "pnpm-workspace.yaml has a code owner: keep its line in .github/CODEOWNERS",
  );
  assert.deepEqual(readdirSync(".").filter((name) => name.startsWith(".pnpmfile")), [], "no pnpmfile");
});

// pnpm lets a dependency that does not come from the registry (a file, a directory, git, a URL) run
// its install scripts only when allowBuilds names it with its source, as `name@file:vendor/x.tgz`.
// Such a source holds a ":", which a package name and its versions never do.
test("allowBuilds in pnpm-workspace.yaml allows no dependency by a local path, git or a URL", () => {
  // A missing allowBuilds is named by the test of the settings above.
  const { allowBuilds } = parse(readText("pnpm-workspace.yaml")) as { allowBuilds?: Record<string, unknown> };
  assert.deepEqual(
    Object.keys(allowBuilds ?? {}).filter((key) => key.includes(":")),
    [],
    "remove this entry from allowBuilds in pnpm-workspace.yaml: it runs, on every install, a script of code " +
      "that is not a published package. Depend on a published version instead",
  );
});

// What follows holds what a job's own steps run before and around the tests. CI runs this file
// with the variables that skip tests removed. A script that CI runs can still change the
// environment of later steps (PATH, BASH_ENV, a preload) and silence it: docs/VERIFICATION.md
// lists what these guards cannot see.

// The action runs inside every job, so what it writes (to $GITHUB_ENV or $GITHUB_PATH, among
// others) reaches the test steps: its command is held whole, and so are the inputs that decide what
// is installed and which files a cache restores.
test("the setup action has only the steps, commands and inputs held here", () => {
  const update = "update this test in tests/repo-conventions.test.ts if this change to the setup action is intended";
  const action = parse(readText(".github/actions/setup/action.yml")) as { runs: { steps: Step[] } };
  assert.deepEqual(Object.keys(action.runs).sort(), ["steps", "using"], update);
  assert.deepEqual(
    action.runs.steps.map(shapeOfStep),
    [
      `uses with(version) | ${actions.pnpm}`,
      `uses with(cache node-version-file) | ${actions.node}`,
      "run shell(bash) | pnpm install --frozen-lockfile",
      `uses with(key path) | ${actions.cache}`,
    ],
    update,
  );
  const [pnpm, node, , cache] = action.runs.steps;
  const manifest = JSON.parse(readText("package.json")) as { packageManager: string };
  assert.equal(`pnpm@${String(pnpm?.with?.["version"])}`, manifest.packageManager, "the pnpm of package.json");
  assert.deepEqual(node?.with, { "node-version-file": ".nvmrc", cache: "pnpm" }, update);
  assert.deepEqual(
    cache?.with,
    {
      path: "contracts/artifacts",
      key: "contract-artifacts-${{ hashFiles('contracts/src/**', 'scripts/check-contracts.mjs', 'pnpm-lock.yaml') }}",
    },
    update,
  );
});

// GITHUB_ENV and GITHUB_PATH, or `github.env` and `github.path` in an expression, name the files
// through which a step sets variables (BASH_ENV, PATH, ...) for the steps after it. The `set-env`
// and `add-path` commands did the same.
const laterStepsFile =
  /GITHUB_(ENV|PATH)|::(set-env|add-path)\b|\b[Gg][Ii][Tt][Hh][Uu][Bb]\s*(\.\s*|\[\s*')([Ee][Nn][Vv]|[Pp][Aa][Tt][Hh])\b/;
// Variables under which a step can pass without its work: they skip tests, run code first, change
// where commands are found or how bash or pnpm runs them, or bring the two commands above back.
const forbiddenName =
  /(?:NODE_OPTIONS|NODE_TEST_[^=\s]*|BASH_ENV|PATH|SHELLOPTS|BASHOPTS|LD_PRELOAD|ACTIONS_ALLOW_UNSECURE_COMMANDS|BASH_FUNC_[^=\s]*|[Pp][Nn][Pp][Mm]_[Cc][Oo][Nn][Ff][Ii][Gg]_[^=\s]*)/
    .source;
const forbiddenVariables = new RegExp(`^${forbiddenName}$`);
// `NAME=` or `NAME+=` in a script: before a command, after `export` or as a word of `env`.
const forbiddenAssignment = new RegExp(`(?<![\\w$.-])${forbiddenName}\\+?=`);
// `-e`, `-eX`, `-ite`, `--env` and `--env-file` of docker, as one word of the options.
const environmentOption = /^(-(?!-)[A-Za-z]*e|--env(-file)?(=|$))/;

/**
 * Whether a container's options may set variables. No shell reads them: as we read the runner's
 * source (not run), it hands the string to a parser of process arguments, where only double quotes
 * group words and a backslash is special only before one. So a single quote or a `\\ ` hides
 * nothing, and each is dropped from a word before it is judged, which can only refuse more.
 */
const setsVariables = (options: unknown): boolean =>
  ([options ?? ""].flat().join(" ").match(/(?:\\\\|\\"|"(?:\\\\|\\"|[^"])*"|[^\s"]|")+/g) ?? [])
    .map((word) => word.replace(/["'\\]/g, ""))
    .some((word) => environmentOption.test(word));

test("an environment option is found as a word of the options, not inside another option's value", () => {
  for (const options of [
    "-e A=1",
    '"-e" A=1',
    "--user 1\n--env A=1",
    ["--user 1", "-e A=1"],
    "--env=A=1",
    "--env-file=./x",
    "--env-file ./x",
    "-eA=1",
    "-ite A=1",
    "--health-cmd 'a -e BASH_ENV=x -e B=c'",
    "--health-cmd='a --env b'",
    "--name a\\ -e BASH_ENV=x",
    '--name a" -e A=1',
    '-"eA=1',
    '--user 1 -"-env=A=1',
    '--name a\\" -e A=1 \\"',
  ]) {
    assert.ok(setsVariables(options), JSON.stringify(options));
  }
  for (const options of ['--health-cmd "test -e /x" --health-retries 10', '--health-cmd="a --env b"', "--entrypoint x", "--user 1001 --ipc=host"]) {
    assert.ok(!setsVariables(options), options);
  }
});

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("no workflow sets a variable that skips tests or runs a file first, and no step writes to later steps", () => {
  const action = parse(readText(".github/actions/setup/action.yml")) as { runs: { steps: Step[] } };
  const files = [
    ...workflowFiles(),
    { file: ".github/actions/setup/action.yml", parsed: { jobs: { setup: { steps: action.runs.steps } } } as unknown as Workflow },
  ];
  for (const { file, parsed } of files) {
    // Everything that can hold variables, with the words that name it.
    const holders: [where: string, holder: unknown][] = [["the workflow", parsed]];
    for (const [name, job] of Object.entries(parsed.jobs) as [string, Job][]) {
      holders.push([`job ${name}`, job]);
      holders.push([`the container of job ${name}`, job.container]);
      const services = isMapping(job.services) ? Object.entries(job.services) : [["(all)", job.services] as const];
      for (const [service, value] of services) holders.push([`service ${service} of job ${name}`, value]);
      for (const [index, step] of (job.steps ?? []).entries()) {
        holders.push([`job ${name}, step ${index + 1}`, step]);
        const problem = scriptProblem(String(step.run ?? ""));
        assert.equal(
          problem,
          undefined,
          `remove this ${problem} from ${file}, job ${name}, step ${index + 1}: under it a command can pass without ` +
            "running its work. For a tool, call it by its full path (a new tool directory goes into the setup " +
            "action, which the code owner reviews); for `env -S`, write the command out. A comment or quoted " +
            `text is read as code: reword it.${ownOptionHint}`,
        );
        assert.ok(
          !laterStepsFile.test(JSON.stringify(step)),
          `remove this write from ${file}, job ${name}, step ${index + 1}: it changes what the later steps run`,
        );
      }
    }
    for (const [where, holder] of holders) {
      assert.ok(
        !String(typeof holder === "string" ? holder : "").includes("${{"),
        `${file}: write out ${where}; its variables cannot be read from an expression`,
      );
      if (!isMapping(holder)) continue;
      const env = holder["env"] ?? {};
      assert.ok(isMapping(env), `${file}: write the env of ${where} as a mapping, so that its names can be read`);
      assert.deepEqual(
        Object.keys(env).filter((name) => forbiddenVariables.test(name)),
        [],
        `remove this variable from ${file}, ${where}: under it a job can pass without running its work`,
      );
      assert.ok(
        !laterStepsFile.test(JSON.stringify(env)),
        `remove this value from ${file}, ${where}: it names the file that sets variables for the later steps`,
      );
      const options = String(holder["options"] ?? "");
      assert.ok(
        !setsVariables(holder["options"]) && !options.includes("${{"),
        `${file}, ${where}: set variables under env, where they are read, not in options: ${options}`,
      );
    }
  }
});

// A shell such as `bash -n {0}` only parses a script, so the step passes without running. ci.yml's
// table holds its own steps' keys; this holds every workflow. In ci.yml itself a default shell also
// reaches the step that runs this file, so only a run outside that workflow sees it.
test("no workflow sets defaults or a step's shell", () => {
  for (const { file, parsed } of workflowFiles()) {
    const jobs = Object.entries(parsed.jobs);
    const found = [
      ...(parsed.defaults === undefined ? [] : ["top-level defaults"]),
      ...jobs.filter(([, job]) => job.defaults !== undefined).map(([name]) => `defaults of job ${name}`),
      ...jobs.flatMap(([name, job]) =>
        (job.steps ?? []).flatMap((step, index) =>
          step.shell === undefined ? [] : [`shell of job ${name}, step ${index + 1}`],
        ),
      ),
    ];
    assert.deepEqual(
      found,
      [],
      `remove these from ${file}: a shell can pass a step without running it (for pipefail, write ` +
        "`set -o pipefail` in the run script)",
    );
  }
});

// pnpm runs these on an install, in the root and in every workspace package: in CI, inside the
// setup action, before anything is checked. A dependency's own are another matter (`allowBuilds`).
const installScripts = /^(preinstall|install|postinstall|preprepare|prepare|postprepare|prepublish.*|pnpm:devPreinstall)$/;

// The text of every package.json script that a workflow or the setup action calls, directly or
// through one of these, by manifest. No package.json has a code owner, so a change here is what
// brings the owner in.
const calledScripts: Record<string, Record<string, string>> = {
  "package.json": {
    "alpha:local": "node scripts/check-contracts.mjs && node --import tsx --test tests/alpha/local-alpha.test.ts",
    build: "pnpm --filter @blink/web build",
    "build:pages": "pnpm --filter @blink/web build:pages",
    "build:services": "node scripts/build-services.mjs",
    "check:boundaries": "node scripts/check-boundaries.mjs",
    "check:changed": "node scripts/check-changed.mjs",
    "check:contracts": "node scripts/check-contracts.mjs",
    "drill:restore:test": "node scripts/check-contracts.mjs && node --import tsx --test tests/alpha/restore-drill.test.ts",
    lint: "node --import tsx scripts/check-lint.ts",
    "q13:invariants": "node --import tsx scripts/q13/run-invariants.ts",
    "test:anvil": "node --import tsx --test tests/anvil/*.test.ts",
    "test:browsers": "playwright test -c tests/browser/playwright.config.ts",
    "test:browsers:live": "node scripts/check-contracts.mjs && playwright test -c tests/alpha/web-live/playwright.config.ts",
    "test:contracts": "node scripts/foundry.mjs forge test --root contracts",
    "test:contracts:seeds":
      "node scripts/foundry.mjs forge test --root contracts --match-contract ProtocolInvariantTest --fuzz-seed 0x01 && " +
      "node scripts/foundry.mjs forge test --root contracts --match-contract ProtocolInvariantTest --fuzz-seed 0x02",
    "test:postgres": "node --import tsx --test --test-concurrency=1 tests/postgres/*.test.ts",
    "test:service-build": "node --test tests/service-build.test.mjs",
    typecheck: "tsc --noEmit && pnpm --filter @blink/web typecheck && pnpm --filter @blink/video typecheck",
  },
  "apps/web/package.json": {
    build: "pnpm run docs:md && next build",
    "build:pages":
      "BLINK_PAGES=1 NEXT_PUBLIC_SITE_URL=https://blinkmarket.xyz pnpm run build && touch out/.nojekyll",
    "docs:md": "node --import tsx scripts/write-docs-md.ts && node --import tsx scripts/copy-deployments.ts",
    typecheck: "tsc --noEmit",
  },
  "video/package.json": { typecheck: "tsc --noEmit" },
};

const manifestScripts = (path: string): Record<string, string> =>
  (JSON.parse(readText(path)) as { scripts?: Record<string, string> }).scripts ?? {};

const manifests = trackedFiles.filter((path) => /(^|\/)package\.json$/.test(path));

/**
 * The ways a script's text is read, so that what any of them shows is found: as written, and with
 * the escapes `\\n`, `\\r`, `\\x0a` and `\\012` as line breaks and `\\t` as a space (`$'…'` and `printf`
 * make them so). A line that ends in a backslash is joined to the next in three ways: with nothing,
 * as the shell does; with a space, which keeps the next line's first word one after a comment; and
 * line by line, with a space after a line that holds `#` and with nothing after any other.
 */
function readings(text: string): string[] {
  const unescaped = text.replace(/\\(?:n|r|x0?[aA]|0?12)/g, "\n").replace(/\\t/g, " ");
  const joins = (read: string): string[] => [
    read.replace(/\\\r?\n/g, ""),
    read.replace(/\\\r?\n/g, " "),
    read.replace(/^([^\n]*)\\\r?\n/gm, (_, line: string) => (line.includes("#") ? `${line} ` : line)),
  ];
  return [...new Set([text, unescaped].flatMap(joins))];
}

/**
 * The options that `env` and `sudo` take themselves, wherever either is named: the words after it
 * up to the command it runs. A separator inside quotes or after a backslash ends nothing. A word
 * that may be an option, an assignment or an option's argument counts as theirs; only a plain word
 * is taken for the command, and none is after a substitution, a redirection or a backslash, since
 * the words of those are not told apart: the command is then read whole.
 */
function ownOptions(read: string): { tool: string; option: string }[] {
  const text = read
    .replace(/\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, (part) => part.replace(/[;&|\n]/g, " "))
    // The `&` of a redirection (`2>&1`, `&>file`) ends no command.
    .replace(/[<>]&|&>/g, ">");
  const found: { tool: string; option: string }[] = [];
  for (const match of text.matchAll(/(?<![\w.-])(env|sudo)(?![\w-])["']?/g)) {
    const tool = match[1]!;
    const rest = /^[^;&|\n]*/.exec(text.slice(match.index + match[0].length))![0];
    const words = rest.match(/(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s"'\\]|["'\\])+/g) ?? [];
    // The options that take the next word as their argument: the last letter of a group, or a long name.
    const short = tool === "env" ? /^-(?!-)[^uCSa]*[uCSa]$/ : /^-(?!-)[^ugDhpCTRUrt]*[ugDhpCTRUrt]$/;
    const long =
      tool === "env"
        ? ["--unset", "--chdir", "--split-string", "--argv0"]
        : ["--user", "--group", "--chdir", "--host", "--prompt", "--close-from", "--command-timeout", "--chroot", "--other-user", "--role", "--type"];
    for (let index = 0; index < words.length; index += 1) {
      const option = words[index]!.replace(/["'\\]/g, "");
      if (option.startsWith("-")) {
        found.push({ tool, option });
        if (short.test(option) || (option.length > 2 && long.some((name) => name.startsWith(option)))) index += 1;
      } else if (/^[^="'\\$`<>(){}]+$/.test(words[index]!) && !/\$[({]|[`<>\\]/.test(words.slice(0, index).join(" "))) {
        break;
      }
    }
  }
  return found;
}

const ownOptionHint =
  " (For `env` and `sudo` this is about their own options, not those of the command they run, unless " +
  "a substitution, a redirection or a backslash has the whole command read as theirs; a variable set " +
  "under the step's `env:` needs no `env` command.)";

/** What a run script's text does that no step may: assign a refused variable, or `env -S`. */
function scriptProblem(run: string): "assignment" | "`env -S`" | undefined {
  for (const read of readings(run)) {
    if (forbiddenAssignment.test(read.replace(/["'\\]/g, ""))) return "assignment";
    if (ownOptions(read).some(({ tool, option }) => tool === "env" && /^-(?!-)[A-Za-z]*S|^--s/.test(option))) {
      return "`env -S`";
    }
  }
  return undefined;
}

test("a refused assignment or env -S is found through escapes and continuations", () => {
  for (const run of [
    "PATH=/x pnpm a",
    "bash -c $'true\\nBASH_ENV=x bash s.sh'",
    "printf 'x\\x0aLD_PRELOAD=y z' | bash",
    "echo \"#\"; BASH_\\\nENV=x true",
    "# x\\\nBASH_\\\nENV=x bash s.sh",
  ]) {
    assert.equal(scriptProblem(run), "assignment", JSON.stringify(run));
  }
  for (const run of [
    'env -S"A=1 bash s.sh"',
    'env -S"-C x bash" -c "set -e; pnpm a"',
    "env -iS 'x y'",
    "env --split-string=x",
    'env A="a;b" -S x',
    "env --split x",
    'env -vS"x y"',
    "env --s=x",
    "env -u A -S x",
    "command env -S x",
    "\\env -S x",
    '"env" -S x',
    'env $(grep -v x .env) -S "a b"',
    'env > l -S "a b"',
    "env -u $(echo A) -S x",
    "env FOO=$(git rev-parse HEAD) node x --seed 1",
  ]) {
    assert.equal(scriptProblem(run), "`env -S`", JSON.stringify(run));
  }
  for (const run of [
    "env -u NODE_OPTIONS node x",
    "TZ=UTC git show -s",
    "printf '%s\\n' \"$PATH\"",
    "git -S x",
    // Options of the command that `env` runs, and words that only hold its name.
    "env FOO=1 pnpm lint --silent",
    "env FOO=1 node x --seed 1",
    "env FOO=1 node --import tsx x --scenarios 10",
    "env FOO=1 curl -sS http://x",
    "docker compose --env-file .env --services",
  ]) {
    assert.equal(scriptProblem(run), undefined, run);
  }
});

// The finder does not tell a comment or a quoted text from a command: whatever it could skip, a
// shell might still run (a heredoc, a string over lines). So every message says this.
const readAsCode = " (A comment or quoted text that mentions pnpm or cd is read as code: reword it.)";

/**
 * The scripts that the pnpm calls in `text` run, each with its manifest; `own` is the manifest of
 * the text. It reads `pnpm [--filter <package>] [run] <script>` and refuses another option, some
 * ways to change directory and pnpm under `pnpm exec`, so that such a call is not read as another
 * script's. `pnpm exec`, `install`, `store` and `--version` run no script.
 */
function scriptCalls(text: string, own: string): { manifest: string; name: string; command: string }[] {
  const calls = new Map<string, { manifest: string; name: string; command: string }>();
  for (const read of readings(text)) {
    for (const call of callsAsRead(read, text, own)) calls.set(`${call.manifest} ${call.name}`, call);
  }
  return [...calls.values()];
}

function callsAsRead(code: string, text: string, own: string): { manifest: string; name: string; command: string }[] {
  const calls: { manifest: string; name: string; command: string }[] = [];
  // The look-ahead keeps each `pnpm` of a command a match of its own.
  const commands = [...code.matchAll(/\bpnpm(?![\w./-])(?=([^&|;\n)]*))/g)];
  if (commands.length === 0) return calls;
  const unquoted = code.replace(/["'\\]/g, "");
  // `cd` anywhere; `-C`, `-D` or `--chdir` as an option of `env` or `sudo` itself, anywhere; those, or
  // `find -execdir`, before pnpm in one command.
  assert.ok(
    !/(?<![\w./-])(cd|pushd)(?![\w./-])/.test(unquoted) &&
      !ownOptions(code).some(({ option }) => /^-(?!-)[A-Za-z]*[CD]|^--c/.test(option)) &&
      !/(?<![\w.-])(-[A-Za-z]*[CD][^\s;&|]*|--chdir(=[^\s;&|]*)?|-execdir|-okdir)(?![\w-])[^;&|\n]*\bpnpm(?![\w./-])/.test(unquoted),
    `\`${text.trim()}\`: it changes directory, so scriptCalls in tests/repo-conventions.test.ts cannot tell ` +
      `which package's script pnpm runs: use pnpm --filter <package> instead.${ownOptionHint}${readAsCode}`,
  );
  for (const [, rest] of commands) {
    const command = `pnpm${rest}`.trim();
    const words = rest!.replace(/["']/g, "").split(/\s+/).filter(Boolean);
    if (words[0] === "--version" || words[0] === "-v") continue;
    let manifest = own;
    if (words[0] === "--filter") {
      const [, selected] = words.splice(0, 2);
      const found = manifests.find((path) => (JSON.parse(readText(path)) as { name?: string }).name === selected);
      assert.ok(
        found,
        `\`${command}\`: scriptCalls reads --filter with the name of one package, and none is ${selected}.${readAsCode}`,
      );
      manifest = found;
    }
    const run = words[0] === "run";
    if (run) words.shift();
    const name = words[0];
    assert.ok(
      name !== undefined && !name.startsWith("-"),
      `\`${command}\`: this form is not allowed in a workflow step; write pnpm [--filter <package>] [run] ` +
        `<script>, or teach scriptCalls in tests/repo-conventions.test.ts this form.${readAsCode}`,
    );
    if (!run && name === "exec") {
      assert.ok(
        !words.some((word) => /\bpnpm\b/.test(word)),
        `\`${command}\`: call the script without pnpm exec.${readAsCode}`,
      );
      continue;
    }
    if (!run && (name === "install" || name === "store")) continue;
    calls.push({ manifest, name, command });
  }
  return calls;
}

test("the finder of script calls follows each form it reads, and refuses the others", () => {
  const calls = (text: string) => scriptCalls(text, "package.json").map((call) => `${call.manifest} ${call.name}`);
  assert.deepEqual(calls("pnpm a && pnpm run b -- --x; pnpm exec c | pnpm install --frozen-lockfile"), [
    "package.json a",
    "package.json b",
  ]);
  assert.deepEqual(calls("pnpm --filter '@blink/web' run a\nX=1 pnpm --filter @blink/video b"), [
    "apps/web/package.json a",
    "video/package.json b",
  ]);
  assert.deepEqual(calls("pnpm run exec; pnpm run install; pnpm \\\n a"), [
    "package.json exec",
    "package.json install",
    "package.json a",
  ]);
  // A name split over lines is read as the shell joins it, after a `#` too, and escapes as breaks.
  for (const [text, name] of [
    ['echo "#"; pnpm a\\\n:evil', "a:evil"],
    ['echo "$#"; pnpm a\\\n:evil', "a:evil"],
    ["bash -c $'set -e\\npnpm a'", "a"],
    ["printf 'set -e\\npnpm a\\n' | bash", "a"],
    ["bash -c $'true\\x0apnpm a'", "a"],
    ["bash -c $'true\\012pnpm a'", "a"],
    ["# x\\\npnpm a\\\n:evil", "a:evil"],
    ["# x\\\npnpm --filter @blink/web a\\\n:evil", "a:evil"],
  ] as const) {
    assert.ok(calls(text).some((call) => call.endsWith(`package.json ${name}`)), JSON.stringify(text));
  }
  // A directory option of another command is not one of `env`.
  for (const text of [
    "git -C x status\npnpm a",
    "git -C x status && pnpm a",
    "git -C x status; pnpm a",
    "tar -C x -xf y && pnpm a",
    "make -C x && pnpm a",
    "gcc -DFOO x.c && pnpm a",
    "curl -D h u && pnpm a",
  ]) {
    assert.deepEqual(calls(text), ["package.json a"], JSON.stringify(text));
  }
  for (const text of [
    "env FOO=1 pnpm a --silent",
    "env FOO=1 node x --check && pnpm a",
    "env FOO=1 curl -sS u; pnpm a",
    "docker compose --env-file .env --services && pnpm a",
  ]) {
    assert.deepEqual(calls(text), ["package.json a"], JSON.stringify(text));
  }
  assert.deepEqual(calls("hashFiles('pnpm-lock.yaml') pnpm-workspace.yaml; pnpm --version; pnpm store path"), []);
  // A comment is read too, and so is every text that only looks like one.
  for (const text of [
    "# pnpm a",
    "pnpm a # pnpm store",
    "cat <<EOF\n# Images $(pnpm a)\nEOF",
    "cat <<'EOF'\n# $(pnpm a)\nEOF",
    "cat <<-EOF\n\t# $(pnpm a)\n\tEOF",
    'echo "\n# $(pnpm a)\n"',
    ": ${x:-y # z}; pnpm a",
    "x=$(\n# $(true\npnpm a)",
    "echo $((16#ff)) # ; pnpm a",
    "[[ $# -gt 0 ]] && pnpm a",
    "# x\\\npnpm a",
    "echo $# ${#x}; pnpm a",
    "x\\\n#y; pnpm a",
  ]) {
    assert.ok(calls(text).includes("package.json a"), JSON.stringify(text));
  }
  for (const text of [
    "pnpm -r a",
    "pnpm --filter=@blink/web a",
    "pnpm --dir video a",
    "pnpm --filter ./apps/* a",
    "pnpm exec pnpm a",
    "cd x && pnpm a",
    "(cd x && pnpm a)",
    "builtin cd x; pnpm a",
    "pushd x\npnpm run a",
    "\\cd x\npnpm a",
    "# we don't cd here\npnpm a",
    "env -C x pnpm a",
    'env -C x bash -c "set -e; pnpm a"',
    "env -C x bash <<EOF\npnpm a\nEOF",
    'echo "#"; env -C x \\\npnpm a',
    "/usr/bin/env -Cx true && pnpm a",
    "bash -c $'set -e\\ncd x\\ntrue; pnpm a'",
    'env A="a;b" -C x bash -c "set -e; pnpm a"',
    'env A=a\\;b -C x bash -c "set -e; pnpm a"',
    "command env -C x pnpm a",
    "\\env -C x true && pnpm a",
    "env -u A -C x true && pnpm a",
    'env "-C" x true && pnpm a',
    "sudo -nD x true && pnpm a",
    "sudo -u root -D x true && pnpm a",
    'sudo -u "a;b" -D x true && pnpm a',
    'env $(grep -v x .env) -C x bash -c "true; pnpm a"',
    'env > l -C x bash -c "true; pnpm a"',
    "bash -c \"env A=\\\"b c d\\\" -C x sh -c 'true; pnpm a'\"",
    'env ${X:-A=1 B C} -C x bash -c "true; pnpm a"',
    'env `cat f` -C x bash -c "true; pnpm a"',
    'env --c=x bash -c "true; pnpm a"',
    "env --c x pnpm a",
    'env 2>&1 -C x bash -c "true; pnpm a"',
    'env &>log -C x bash -c "true; pnpm a"',
    "sudo --chdir=x true; pnpm a",
    "env -iC x pnpm a",
    "env --chdir=x pnpm a",
    "sudo -D x pnpm a",
    "find x -execdir pnpm a \\;",
    "corepack enable pnpm",
    "which pnpm",
    "npm install -g pnpm",
    "pnpm a # pnpm",
  ]) {
    assert.throws(() => calls(text), /read as code/, JSON.stringify(text));
  }
});

test("every package.json script that a workflow calls has the text held here", () => {
  const action = parse(readText(".github/actions/setup/action.yml")) as { runs: { steps: Step[] } };
  const jobs = workflowFiles().flatMap(({ parsed }) => Object.values(parsed.jobs));
  const steps = [...jobs.flatMap((job) => job.steps ?? []), ...action.runs.steps];
  const texts = steps.map((step) => ({ text: String(step.run ?? ""), manifest: "package.json" }));
  assert.deepEqual(
    steps.filter((step) => step["working-directory"] !== undefined && /\bpnpm(?![\w./-])/.test(String(step.run))),
    [],
    "remove working-directory from this step: there pnpm runs another package's script, so use pnpm --filter " +
      `<package>.${readAsCode}`,
  );
  const called = new Map<string, Set<string>>();
  // The list grows while it is read: a called script can call another.
  for (const { text, manifest } of texts) {
    for (const call of scriptCalls(text, manifest)) {
      assert.ok(
        Object.hasOwn(manifestScripts(call.manifest), call.name),
        `\`${call.command}\`: ${call.manifest} has no script ${call.name}, and this form of pnpm is not allowed in a ` +
          `workflow step.${readAsCode}`,
      );
      const names = called.get(call.manifest) ?? new Set<string>();
      called.set(call.manifest, names);
      if (names.has(call.name)) continue;
      names.add(call.name);
      texts.push({ text: manifestScripts(call.manifest)[call.name] ?? "", manifest: call.manifest });
    }
  }
  const update = "update the table in tests/repo-conventions.test.ts if this change is intended";
  const listed = (entries: [string, Iterable<string>][]) =>
    entries.flatMap(([manifest, names]) => [...names].map((name) => `${manifest}: ${name}`)).sort();
  assert.deepEqual(
    listed([...called]),
    listed(Object.entries(calledScripts).map(([manifest, scripts]) => [manifest, Object.keys(scripts)])),
    `the scripts that the workflows call: ${update}.${readAsCode}`,
  );
  for (const [manifest, scripts] of Object.entries(calledScripts)) {
    for (const [name, text] of Object.entries(scripts)) {
      assert.equal(manifestScripts(manifest)[name], text, `the script ${name} of ${manifest}: ${update}`);
    }
  }
});

test("no package has an install script, and no script that CI calls has a pre or post script", () => {
  assert.deepEqual(
    trackedFiles.filter((path) => /(^|\/)(package\.(yaml|json5)|binding\.gyp)$/.test(path)),
    [],
    "pnpm reads these for scripts or builds them on install, and this test reads only package.json: use package.json",
  );
  assert.ok(manifests.length > 10, "the workspace packages were not found");
  const found = manifests.flatMap((path) =>
    Object.keys(manifestScripts(path))
      .filter((name) => installScripts.test(name))
      .map((name) => `${path}: ${name}`),
  );
  // `pnpm <name>` runs pre<name> before and post<name> after.
  for (const [manifest, scripts] of Object.entries(calledScripts)) {
    for (const name of Object.keys(manifestScripts(manifest))) {
      const hooked = /^(?:pre|post)(.+)$/.exec(name)?.[1];
      if (hooked !== undefined && hooked in scripts) found.push(`${manifest}: ${name}`);
    }
  }
  assert.deepEqual(found, [], "pnpm runs these by their names alone: remove them, and call what they did from a step");
});

// --- English-only internal markdown -------------------------------------------------------

// Legacy research files written entirely in Chinese. The list only shrinks: translate or delete a
// file, then remove its entry.
const legacyChineseMarkdown = [
  "docs/superpowers/specs/2026-11-17-long-horizon-review/mechanism-prior-art-sources.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/participant-review-report.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/prediction-markets-and-agent-commerce.md",
  "docs/superpowers/specs/2026-11-17-long-horizon-review/reopened-decisions-proposals.md",
];

test("internal markdown is English; Chinese appears only in quotes, code, blockquotes and zh-TW links", () => {
  const markdown = trackedFiles.filter(
    (path) => path.endsWith(".md") && !path.endsWith(".zh-TW.md"),
  );
  assert.ok(markdown.length > 50, `markdown files found: ${markdown.length}`);
  const offences: string[] = [];
  for (const path of markdown) {
    if (legacyChineseMarkdown.includes(path)) continue;
    for (const hit of chineseLines(readText(path))) {
      offences.push(`${path}:${hit.line}: ${hit.text}`);
    }
  }
  assert.deepEqual(
    offences,
    [],
    "Internal docs are written in English only (AGENTS.md, project conventions). Translate the " +
      "text, or put it in a zh-TW companion file, a quote or a code span.",
  );
});

test("the legacy Chinese allowlist only shrinks", () => {
  for (const path of legacyChineseMarkdown) {
    assert.ok(trackedFiles.includes(path), `${path} no longer exists: remove its allowlist entry`);
    assert.ok(
      hanPattern.test(readText(path)),
      `${path} has no Chinese text left: remove its allowlist entry`,
    );
  }
});

test("the Chinese-text scanner skips code, quotes, blockquotes and zh-TW links but not prose", () => {
  const scan = (text: string) => chineseLines(text).map((hit) => hit.line);
  assert.deepEqual(scan("plain \u4e2d\u6587 prose"), [1]);
  assert.deepEqual(scan("a `\u4e2d` code span"), []);
  assert.deepEqual(scan('a "\u4e2d" quote and \u201c\u4e2d\u201d and \u300c\u4e2d\u300d'), []);
  assert.deepEqual(scan("see [\u4e2d\u6587](README.zh-TW.md) here"), []);
  assert.deepEqual(scan("> \u4e2d\u6587 blockquote"), []);
  assert.deepEqual(scan("```\n\u4e2d\u6587\n```\n\u4e2d\u6587"), [4]);
  assert.deepEqual(scan("it's \u4e2d\u6587 and it's"), [1]);
  // A longer fence stays open across shorter fence lines inside it.
  assert.deepEqual(scan("````md\n```\n\u4e2d\u6587\n```\n\u4e2d\u6587\n````\n\u4e2d\u6587"), [7]);
  // A fence of the other character, or one with text after it, does not close the block.
  assert.deepEqual(scan("```\n~~~\n\u4e2d\u6587\n```js\n\u4e2d\u6587\n```\n\u4e2d\u6587"), [7]);
});

// --- English-only code, comments and configuration --------------------------------------------

// Non-markdown files that hold Chinese on purpose.
const chineseTextAllowlist = new Map([
  ["tests/status-copy.test.ts", "asserts the zh-TW product copy"],
  [
    "docs/superpowers/specs/2026-11-17-long-horizon-review/review-charts.html",
    "chart page of the frozen all-Chinese legacy review",
  ],
]);

// Binary assets and documents; a NUL byte marks any other binary file.
const binaryExtensions = /\.(png|jpe?g|gif|webp|ico|mp4|wav|woff2?|pdf|zip)$/i;

function nonMarkdownChineseLines(path: string, buffer: Buffer): { line: number; text: string }[] {
  if (binaryExtensions.test(path) || buffer.includes(0)) return [];
  const found: { line: number; text: string }[] = [];
  buffer
    .toString("utf8")
    .split("\n")
    .forEach((raw, index) => {
      if (hanPattern.test(raw)) found.push({ line: index + 1, text: raw.trim().slice(0, 80) });
    });
  return found;
}

test("source, scripts and configuration hold no Chinese text outside the allowlist", () => {
  const offences: string[] = [];
  for (const path of trackedFiles) {
    if (path.endsWith(".md") || chineseTextAllowlist.has(path)) continue;
    for (const hit of nonMarkdownChineseLines(path, readFileSync(path))) {
      offences.push(`${path}:${hit.line}: ${hit.text}`);
    }
  }
  assert.deepEqual(
    offences,
    [],
    "Code, comments, strings served by the API and configuration are English (AGENTS.md). " +
      "Translate the text; a file that holds Chinese on purpose goes in chineseTextAllowlist " +
      "with its reason.",
  );
});

test("the English-only allowlist only shrinks", () => {
  for (const path of chineseTextAllowlist.keys()) {
    assert.ok(trackedFiles.includes(path), `${path} no longer exists: remove its allowlist entry`);
    assert.ok(
      hanPattern.test(readText(path)),
      `${path} has no Chinese text left: remove its allowlist entry`,
    );
  }
});

test("the non-markdown Chinese scanner reports lines and skips binary files", () => {
  const text = (value: string) => Buffer.from(value, "utf8");
  assert.deepEqual(
    nonMarkdownChineseLines("a.ts", text("ok\n// \u4e2d\u6587\nok")).map((hit) => hit.line),
    [2],
  );
  assert.deepEqual(nonMarkdownChineseLines("a.ts", text("plain english")), []);
  assert.deepEqual(nonMarkdownChineseLines("a.pdf", text("\u4e2d\u6587")), []);
  assert.deepEqual(nonMarkdownChineseLines("a.bin", Buffer.concat([text("\u4e2d\u6587"), Buffer.from([0])])), []);
});

// --- No machine-specific paths --------------------------------------------------------------

// A home directory path. It must follow the start of the line or a character that cannot be part
// of a path segment, so `apps/web/components/home/` and `./home/x` do not match, while `=`, `:`,
// `[`, `<`, `,` and `/` (as in `file:///`) in front of it do. The trailing slash is optional.
const homePath =
  /(?:^|[^A-Za-z0-9_.-])(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+)|[A-Za-z]:\\Users\\/i;

test("tracked text files hold no absolute home paths", () => {
  const offences: string[] = [];
  for (const path of trackedFiles) {
    if (path === "pnpm-lock.yaml") continue;
    const buffer = readFileSync(path);
    if (buffer.includes(0)) continue;
    buffer
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (homePath.test(line)) offences.push(`${path}:${index + 1}`);
      });
  }
  assert.deepEqual(
    offences,
    [],
    "Tracked files never describe a particular machine or account: replace the absolute home " +
      "path with a repository-relative path or a placeholder.",
  );
});

test("the home-path pattern matches host paths but not repository paths", () => {
  // Samples are assembled at run time so that this file holds no literal home path itself.
  const home = "/ho" + "me/someone";
  const users = "/Us" + "ers/someone";
  const windows = "C:" + "\\Us" + "ers\\Someone";
  for (const sample of [
    `cd ${home}/project`,
    `path=${users}/work`,
    `"${windows}\\x"`,
    `(${home}/x)`,
    `PATH=a:${home}/bin`,
    `file://${users}/x`,
    `[${home}]`,
    `<${home}/x>`,
    `a,${home}/x`,
    `HOME=${home}`,
    `${home}/x`,
  ]) {
    assert.ok(homePath.test(sample), sample);
  }
  for (const sample of [
    "apps/web/components/home/Hero.tsx",
    "see ./home/x/y",
    "src/Users/x/y",
    "a.b/home/c",
    "home/x",
  ]) {
    assert.ok(!homePath.test(sample), sample);
  }
});

// --- Shipped migrations are forward-only ----------------------------------------------------

const migrationDirectory = "packages/adapters/migrations";

// The same file selection and hash the migration runner records (packages/adapters/src/migrations.ts).
function migrationChecksums(): Record<string, string> {
  const checksums: Record<string, string> = {};
  for (const name of readdirSync(migrationDirectory)
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()) {
    const sql = readFileSync(join(migrationDirectory, name), "utf8");
    checksums[name] = createHash("sha256").update(sql).digest("hex");
  }
  return checksums;
}

// Why `current` breaks the lock held by `locked`: a file with no pin, a pin with no file, or a file
// that no longer hashes to its pin. Each message names the file; a changed file also names the
// pinned and the actual SHA-256.
function lockProblems(locked: Record<string, string>, actual: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(actual)) {
    if (!(name in locked)) problems.push(`${name} is not in checksums.json`);
  }
  for (const name of Object.keys(locked)) {
    if (!(name in actual)) problems.push(`${name} is locked but missing from the directory`);
  }
  for (const [name, checksum] of Object.entries(actual)) {
    if (name in locked && locked[name] !== checksum) {
      problems.push(
        `${name} changed after it was pinned: pinned sha256 ${locked[name]}, actual sha256 ${checksum}`,
      );
    }
  }
  return problems;
}

const lockAdvice =
  "Shipped migrations are forward-only: a database that applied one records its checksum and " +
  "the runner refuses a changed file. Add a new migration instead of editing a shipped one, " +
  "then pin the new file in checksums.json.";

test("every migration matches its pinned checksum; shipped migrations are forward-only", () => {
  const locked = JSON.parse(
    readText(join(migrationDirectory, "checksums.json")),
  ) as Record<string, string>;
  assert.deepEqual(lockProblems(locked, migrationChecksums()), [], lockAdvice);
  assert.deepEqual(Object.keys(locked), Object.keys(locked).sort(), "checksums.json is sorted");
});

test("a lock problem names the file and, for a changed file, the pinned and the actual SHA-256", () => {
  const pinned = "a".repeat(64);
  const edited = "b".repeat(64);
  assert.deepEqual(lockProblems({ "0001_a.sql": pinned }, { "0001_a.sql": pinned }), []);
  const changed = lockProblems({ "0001_a.sql": pinned }, { "0001_a.sql": edited }).join("\n");
  assert.ok(changed.includes("0001_a.sql"), changed);
  assert.ok(changed.includes(pinned), "the pinned SHA-256");
  assert.ok(changed.includes(edited), "the actual SHA-256");
  assert.match(lockProblems({}, { "0002_b.sql": pinned }).join("\n"), /0002_b\.sql is not in checksums\.json/);
  assert.match(lockProblems({ "0003_c.sql": pinned }, {}).join("\n"), /0003_c\.sql is locked but missing/);
});

// The lock above compares two files of the same checkout, so an author who edits a migration and
// refreshes its pin passes it. This compares against the base branch, which the author cannot edit:
// whatever exists there must be unchanged here.
interface MigrationState {
  hashes: Record<string, string>;
  pins: Record<string, string>;
}

function baselineProblems(ref: string, base: MigrationState, current: MigrationState): string[] {
  const problems: string[] = [];
  for (const [name, hash] of Object.entries(base.hashes)) {
    if (!(name in current.hashes)) {
      problems.push(`${name} exists on ${ref} but is missing here`);
    } else if (current.hashes[name] !== hash) {
      problems.push(
        `${name} differs from ${ref}: ${ref} sha256 ${hash}, here sha256 ${current.hashes[name]}`,
      );
    }
  }
  for (const [name, pin] of Object.entries(base.pins)) {
    if (current.pins[name] !== pin) {
      problems.push(
        `the checksums.json entry of ${name} differs from ${ref}: ${ref} has ${pin}, here ${current.pins[name] ?? "none"}`,
      );
    }
  }
  return problems;
}

// The state of the migration directory at `ref`, read with git so the working tree cannot alter it.
function migrationsAt(ref: string, cwd?: string): MigrationState {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const hashes: Record<string, string> = {};
  for (const name of git("ls-tree", "--name-only", "-z", `${ref}:${migrationDirectory}`)
    .split("\0")
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()) {
    hashes[name] = createHash("sha256").update(git("show", `${ref}:${migrationDirectory}/${name}`)).digest("hex");
  }
  const pins = JSON.parse(git("show", `${ref}:${migrationDirectory}/checksums.json`)) as Record<string, string>;
  return { hashes, pins };
}

const git = (cwd: string | undefined, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

const baseRefs = ["origin/main", "main"];

function baseRef(cwd?: string): string | undefined {
  return baseRefs.find((ref) => {
    try {
      git(cwd, "rev-parse", "--verify", "--quiet", `${ref}:${migrationDirectory}/checksums.json`);
      return true;
    } catch {
      return false;
    }
  });
}

type Baseline = { ref: string; label: string; commit: string } | { skip: string } | { fail: string };

// The baseline is the merge base of the base branch and HEAD, not the tip of the base branch: a
// migration that main gained after this branch forked is not a deletion here. The merge base needs
// the history, so the conventions job checks out with fetch-depth 0. A checkout without any base
// ref skips with a note, except where `requireBase` is set (the conventions job sets
// BLINK_REQUIRE_MIGRATION_BASELINE=1): there a missing base is a failure, never a silent skip.
function resolveBaseline(requireBase: boolean, cwd?: string): Baseline {
  const ref = baseRef(cwd);
  if (ref === undefined) {
    const reason = "no origin/main or main ref in this checkout to compare against";
    return requireBase
      ? { fail: `${reason}; fetch the base branch (actions/checkout with fetch-depth: 0) so the migration baseline can run` }
      : { skip: reason };
  }
  let commit: string;
  try {
    commit = git(cwd, "merge-base", ref, "HEAD").trim();
  } catch {
    // No common history (a shallow checkout): the tip of the ref is the best baseline left.
    commit = git(cwd, "rev-parse", ref).trim();
  }
  return { ref, label: `${ref} (merge base ${commit.slice(0, 12)})`, commit };
}

const currentMigrations = (): MigrationState => ({
  hashes: migrationChecksums(),
  pins: JSON.parse(readText(join(migrationDirectory, "checksums.json"))) as Record<string, string>,
});

const baseline = resolveBaseline(process.env.BLINK_REQUIRE_MIGRATION_BASELINE === "1");
test(
  "no migration or pinned checksum that exists on the base branch has changed",
  { skip: "skip" in baseline ? baseline.skip : false },
  () => {
    assert.ok(!("fail" in baseline), "fail" in baseline ? baseline.fail : "");
    const resolved = baseline as { label: string; commit: string };
    assert.deepEqual(baselineProblems(resolved.label, migrationsAt(resolved.commit), currentMigrations()), [], lockAdvice);
  },
);

test("the baseline check catches an edited migration whose pin was refreshed to match", () => {
  const state = (hash: string, pin = hash): MigrationState => ({
    hashes: { "0001_a.sql": hash, "0002_b.sql": "c".repeat(64) },
    pins: { "0001_a.sql": pin, "0002_b.sql": "c".repeat(64) },
  });
  const shipped = state("a".repeat(64));
  assert.deepEqual(baselineProblems("main", shipped, shipped), []);
  // A new migration with its pin is the allowed change.
  assert.deepEqual(
    baselineProblems("main", shipped, {
      hashes: { ...shipped.hashes, "0003_d.sql": "d".repeat(64) },
      pins: { ...shipped.pins, "0003_d.sql": "d".repeat(64) },
    }),
    [],
  );
  const edited = baselineProblems("main", shipped, state("e".repeat(64)));
  assert.equal(edited.length, 2, edited.join("\n"));
  assert.ok(edited.some((problem) => problem.includes("0001_a.sql differs from main") && problem.includes("a".repeat(64))));
  assert.ok(edited.some((problem) => /checksums\.json entry of 0001_a\.sql/.test(problem)));
  // The file is edited but its pin is left alone: the pin still equals the base's.
  assert.equal(baselineProblems("main", shipped, state("e".repeat(64), "a".repeat(64))).length, 1);
  assert.match(
    baselineProblems("main", shipped, { hashes: { "0002_b.sql": "c".repeat(64) }, pins: shipped.pins }).join("\n"),
    /0001_a\.sql exists on main but is missing here/,
  );
  assert.match(
    baselineProblems("main", shipped, { hashes: shipped.hashes, pins: { "0002_b.sql": "c".repeat(64) } }).join("\n"),
    /checksums\.json entry of 0001_a\.sql differs from main: main has a+, here none/,
  );
});

test("the baseline reads the migrations of a git ref, not the working tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "conventions-baseline-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    mkdirSync(join(dir, migrationDirectory), { recursive: true });
    const sql = "CREATE TABLE a (id int);\n";
    writeFileSync(join(dir, migrationDirectory, "0001_a.sql"), sql);
    writeFileSync(join(dir, migrationDirectory, "notes.txt"), "not a migration\n");
    const hash = createHash("sha256").update(sql).digest("hex");
    writeFileSync(join(dir, migrationDirectory, "checksums.json"), JSON.stringify({ "0001_a.sql": hash }));
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(dir, migrationDirectory, "0001_a.sql"), "DROP TABLE a;\n");
    assert.deepEqual(migrationsAt("main", dir), {
      hashes: { "0001_a.sql": hash },
      pins: { "0001_a.sql": hash },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A throwaway repository with one shipped migration on `main`.
function withMigrationRepo(body: (dir: string, run: (...args: string[]) => string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "conventions-baseline-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    mkdirSync(join(dir, migrationDirectory), { recursive: true });
    run("init", "-q", "-b", "main");
    body(dir, run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeMigration(dir: string, name: string, sql: string, pin = sql): void {
  writeFileSync(join(dir, migrationDirectory, name), sql);
  const lockFile = join(dir, migrationDirectory, "checksums.json");
  const pins = existsSync(lockFile) ? (JSON.parse(readFileSync(lockFile, "utf8")) as Record<string, string>) : {};
  pins[name] = createHash("sha256").update(pin).digest("hex");
  writeFileSync(lockFile, JSON.stringify(pins));
}

test("a checkout without a base ref skips with a note, and fails where the base is required", () => {
  withMigrationRepo((dir, run) => {
    writeMigration(dir, "0001_a.sql", "CREATE TABLE a (id int);\n");
    run("add", "-A");
    run("commit", "-q", "-m", "base");
    run("branch", "-m", "topic"); // no main or origin/main is left
    const lenient = resolveBaseline(false, dir);
    assert.ok("skip" in lenient && /no origin\/main or main ref/.test(lenient.skip), JSON.stringify(lenient));
    const strict = resolveBaseline(true, dir);
    assert.ok("fail" in strict && /fetch the base branch/.test(strict.fail), JSON.stringify(strict));
  });
});

test("the baseline is the merge base: a migration main gained after the fork is not a deletion", () => {
  withMigrationRepo((dir, run) => {
    writeMigration(dir, "0001_a.sql", "CREATE TABLE a (id int);\n");
    run("add", "-A");
    run("commit", "-q", "-m", "base");
    const fork = run("rev-parse", "HEAD").trim();
    run("checkout", "-q", "-b", "area/topic");
    writeMigration(dir, "0002_topic.sql", "CREATE TABLE t (id int);\n");
    run("add", "-A");
    run("commit", "-q", "-m", "topic");
    run("checkout", "-q", "main");
    writeMigration(dir, "0003_main.sql", "CREATE TABLE m (id int);\n");
    run("add", "-A");
    run("commit", "-q", "-m", "main moves on");
    run("checkout", "-q", "area/topic");

    const resolved = resolveBaseline(true, dir);
    assert.ok("commit" in resolved, JSON.stringify(resolved));
    assert.equal(resolved.commit, fork);
    assert.match(resolved.label, /^main \(merge base [0-9a-f]{12}\)$/);
    const current = (): MigrationState => {
      const hashes: Record<string, string> = {};
      for (const name of readdirSync(join(dir, migrationDirectory)).filter((file) => file.endsWith(".sql")).sort()) {
        hashes[name] = createHash("sha256").update(readFileSync(join(dir, migrationDirectory, name))).digest("hex");
      }
      return { hashes, pins: JSON.parse(readFileSync(join(dir, migrationDirectory, "checksums.json"), "utf8")) };
    };
    assert.deepEqual(baselineProblems(resolved.label, migrationsAt(resolved.commit, dir), current()), []);

    // A file that existed at the fork point still may not change, even with its pin refreshed.
    writeMigration(dir, "0001_a.sql", "DROP TABLE a;\n");
    const edited = baselineProblems(resolved.label, migrationsAt(resolved.commit, dir), current());
    assert.equal(edited.length, 2, edited.join("\n"));
    assert.ok(edited[0]!.includes("0001_a.sql differs from main (merge base"), edited[0]);
  });
});

// Every DROP in a migration names its objects, so no migration uses CASCADE.
function withoutSqlComments(sql: string): string {
  let out = "";
  let index = 0;
  while (index < sql.length) {
    const rest = sql.slice(index);
    const before = index === 0 ? "" : sql[index - 1]!;
    let match: RegExpExecArray | null;
    if (rest.startsWith("--")) {
      index = sql.indexOf("\n", index) === -1 ? sql.length : sql.indexOf("\n", index);
      out += " ";
    } else if (rest.startsWith("/*")) {
      // PostgreSQL block comments nest.
      let depth = 0;
      do {
        if (sql.startsWith("/*", index)) {
          depth += 1;
          index += 2;
        } else if (sql.startsWith("*/", index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      } while (depth > 0 && index < sql.length);
      out += " ";
    } else if (
      rest[0] === "$" &&
      !/[A-Za-z0-9_$]/.test(before) &&
      (match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest)) !== null
    ) {
      const close = sql.indexOf(match[0], index + match[0].length);
      const end = close === -1 ? sql.length : close + match[0].length;
      out += sql.slice(index, end);
      index = end;
    } else if (rest[0] === "'" || rest[0] === '"') {
      // A quoted string or identifier is kept whole, so a `--` inside it starts no comment. A
      // doubled quote stays inside; an E'...' string also honours backslash escapes.
      const quote = rest[0];
      const escaped = quote === "'" && /^[eE]$/.test(before) && !/[A-Za-z0-9_]/.test(sql[index - 2] ?? "");
      let end = index + 1;
      while (end < sql.length) {
        if (escaped && sql[end] === "\\") end += 2;
        else if (sql[end] === quote && sql[end + 1] === quote) end += 2;
        else if (sql[end] === quote) break;
        else end += 1;
      }
      end = Math.min(end + 1, sql.length);
      out += sql.slice(index, end);
      index = end;
    } else {
      out += rest[0];
      index += 1;
    }
  }
  return out;
}

test("the CASCADE finder ignores SQL comments", () => {
  assert.match(withoutSqlComments("DROP TABLE a cascade;"), /\bcascade\b/i);
  assert.doesNotMatch(withoutSqlComments("-- never CASCADE\n/* CASCADE */ DROP TABLE a;"), /\bcascade\b/i);
  assert.doesNotMatch(withoutSqlComments("/* a /* nested CASCADE */ still CASCADE */ DROP TABLE a;"), /\bcascade\b/i);
});

test("the CASCADE finder keeps SQL that follows a quoted comment marker", () => {
  const caught = (sql: string) => /\bcascade\b/i.test(withoutSqlComments(sql));
  assert.ok(caught("SELECT '--'; DROP TABLE old_table CASCADE;"));
  assert.ok(caught('SELECT "--"; DROP TABLE old_table CASCADE;'));
  assert.ok(caught("SELECT '/*'; DROP TABLE old_table CASCADE; SELECT '*/';"));
  assert.ok(caught("SELECT 'it''s --'; DROP TABLE old_table CASCADE;"));
  assert.ok(caught("SELECT E'it\\'s --'; DROP TABLE old_table CASCADE;"));
  assert.ok(caught("DO $$ BEGIN DROP TABLE a CASCADE; END $$;"));
  assert.ok(caught("DO $body$ BEGIN -- x\n DROP TABLE a CASCADE; END $body$;"));
  assert.ok(caught("SELECT $1; -- ok\nDROP TABLE a CASCADE;"));
  // A real comment after a quoted string is still removed.
  assert.ok(!caught("SELECT 'a'; -- CASCADE"));
  assert.ok(!caught("SELECT 'a' /* CASCADE */;"));
  assert.ok(!caught("SELECT '--'; -- CASCADE"));
});

test("no migration uses CASCADE", () => {
  const offences = readdirSync(migrationDirectory)
    .filter((file) => file.endsWith(".sql"))
    .filter((file) =>
      /\bcascade\b/i.test(withoutSqlComments(readText(join(migrationDirectory, file)))),
    );
  assert.deepEqual(
    offences,
    [],
    "Every DROP in a migration names its objects: list the dependent objects instead of CASCADE.",
  );
});

// --- The REPLAY market-spec fixture can never pass as a LIVE spec ---------------------------

const replaySpecPath = "fixtures/replay/market-spec.json";

// Why a market spec could be mistaken for a live one: not marked REPLAY, a deadline still ahead,
// or a source or company that could exist.
function replaySpecProblems(spec: Record<string, unknown>, nowSeconds: number): string[] {
  const problems: string[] = [];
  if (spec.mode !== "REPLAY") problems.push(`mode is ${String(spec.mode)}, not REPLAY`);
  for (const field of ["closeAt", "proposalDeadline", "hardDeadline"]) {
    const value = spec[field];
    if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) >= nowSeconds) {
      problems.push(`${field} is not a time in the past`);
    }
  }
  const sources = Array.isArray(spec.sourceAllowlist) ? (spec.sourceAllowlist as unknown[]) : [];
  if (sources.length === 0) problems.push("sourceAllowlist is empty");
  for (const source of sources) {
    let host = "";
    try {
      host = new URL(String(source)).hostname;
    } catch {
      // An unparsable source stays an offence below.
    }
    if (host !== "example.com") problems.push(`source ${String(source)} is not on example.com`);
  }
  if (typeof spec.entityId !== "string" || !/^fixture-.*-not-real$/.test(spec.entityId)) {
    problems.push(`entityId ${String(spec.entityId)} is not a made-up fixture company`);
  }
  return problems;
}

const readReplaySpec = (): Record<string, unknown> =>
  JSON.parse(readText(replaySpecPath)) as Record<string, unknown>;

test("the REPLAY market-spec fixture is expired and names only example.com and a made-up company", () => {
  assert.deepEqual(
    replaySpecProblems(readReplaySpec(), Date.now() / 1000),
    [],
    `${replaySpecPath} must never pass as a LIVE market spec: keep it marked REPLAY, with every ` +
      "deadline in the past, only example.com sources and a company that does not exist.",
  );
});

test("the REPLAY fixture check rejects a spec that could pass as live", () => {
  const spec = readReplaySpec();
  const now = Date.now() / 1000;
  const future = String(Math.floor(now) + 86_400);
  const problems = (change: Record<string, unknown>) => replaySpecProblems({ ...spec, ...change }, now);
  assert.ok(problems({ mode: "LIVE" }).length > 0, "mode LIVE");
  for (const field of ["closeAt", "proposalDeadline", "hardDeadline"]) {
    assert.ok(problems({ [field]: future }).length > 0, `${field} in the future`);
  }
  assert.ok(problems({ sourceAllowlist: ["https://sec.gov/x"] }).length > 0, "a real source");
  assert.ok(problems({ sourceAllowlist: ["https://example.com.evil.test/x"] }).length > 0, "lookalike host");
  assert.ok(problems({ sourceAllowlist: [] }).length > 0, "no sources");
  assert.ok(problems({ entityId: "acme-corp" }).length > 0, "a company that could exist");
});

// --- The auto-loaded agent instructions stay small ------------------------------------------

const agentInstructionBudgetBytes = 4000;

test("the auto-loaded agent instructions stay within their budget", () => {
  assert.equal(
    readText("CLAUDE.md").trim(),
    "@AGENTS.md",
    "CLAUDE.md only imports AGENTS.md: put instructions in AGENTS.md, or better in docs/.",
  );
  const size = Buffer.byteLength(readText("AGENTS.md"), "utf8");
  assert.ok(
    size <= agentInstructionBudgetBytes,
    `AGENTS.md is ${size} bytes, over its ${agentInstructionBudgetBytes}-byte budget. Every session loads it: ` +
      "move process or reference text to docs/ (for example docs/AGENT_PROCESS.md) and link it; do not raise the budget.",
  );
});

// --- Source-exported packages ---------------------------------------------------------------

// These packages expose TypeScript source to the web bundler, so every export target is a real .ts file.
function stringTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringTargets);
  }
  return [];
}

for (const name of ["domain", "schemas", "client"]) {
  test(`@blink/${name} exports only existing .ts files`, () => {
    const manifest = JSON.parse(readText(`packages/${name}/package.json`)) as {
      exports?: unknown;
      main?: string;
    };
    const targets = stringTargets(manifest.exports ?? manifest.main);
    assert.ok(targets.length > 0, `packages/${name}/package.json has no exports or main`);
    for (const target of targets) {
      assert.ok(
        target.endsWith(".ts"),
        `packages/${name} exports ${target}: source-exported packages must point at .ts files (Turbopack reads source, not emitted JS)`,
      );
      assert.ok(existsSync(join(`packages/${name}`, target)), `packages/${name} exports a missing file: ${target}`);
    }
  });
}

// --- Checks stay honest: no focused or skipped test ------------------------------------------

const codeFile = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const codeFiles = trackedFiles.filter((path) => codeFile.test(path));

// Skips that stand on purpose, each named by its test's title. A name only leaves the list; a
// focused test is never allowed.
const needsPostgres = "needs a real PostgreSQL (TEST_POSTGRES_ADMIN_URL); the CI job that sets it runs the suite";
const needsDocker = "needs a Docker daemon; no CI job builds the images (docs/DEVELOPMENT.md), so CI does not run it";
const viewportOnly = "the behaviour exists at one viewport size: the other Playwright projects have nothing to check";
const noActionlint = "a machine that cannot download actionlint; CI (the CI variable) fails instead";
const allowedSkips: readonly Allowed<FocusKind>[] = [
  [
    "tests/alpha/autonomous.test.ts",
    "skip",
    [
      "every autonomous scenario passes",
      "drill reports a stalled scenario by name",
      "a stalled market response reaches cleanup and writes a failure report",
    ],
    needsPostgres + " (nightly drill)",
  ],
  ["tests/alpha/local-alpha.test.ts", "skip", ["infrastructure alone serves a normal market lifecycle for independent actors"], needsPostgres + " (alpha-local)"],
  ["tests/browser/home.spec.ts", "skip", ["on mobile the advantages start collapsed behind a show-all button and the hero CTA shows"], viewportOnly],
  ["tests/browser/market-detail.spec.ts", "skip", ["the chart marks each window with changes and each all-carried window, and its tooltip names both"], viewportOnly],
  ["tests/browser/nav.spec.ts", "skip", ["docs sidebar details is collapsible on mobile"], viewportOnly],
  ["tests/browser/spine.spec.ts", "skip", ["how-it-works spine fully draws after scrolling chapters through"], "the spine is not displayed below 760px: nothing to measure there"],
  ["tests/cdp/cdp-wallet.test.ts", "skip", ["CDP server account onboards and signs every agent payload"], "needs CDP credentials; run by hand (pnpm check:cdp-wallet), never by CI"],
  [
    "tests/images.test.mjs",
    "skip",
    [
      'name + " image runs as a non-root user"',
      'name + " image holds only its bundle and no secret or source"',
      'name + " entry fails closed without configuration"',
      'name + " healthcheck uses /health/live and the stub reports healthy"',
    ],
    needsDocker,
  ],
  [
    "tests/repo-conventions.test.ts",
    "skip",
    ["no migration or pinned checksum that exists on the base branch has changed"],
    "a checkout without origin/main has no migration baseline; the conventions job fails instead",
  ],
  [
    "tests/workflow-lint.test.ts",
    "skip",
    ["actionlint refuses a workflow with a broken job reference and expression", "every workflow passes actionlint"],
    noActionlint,
  ],
];

const scanFocus = (files: readonly string[]) =>
  new Map(files.map((path) => [path, findFocusAndSkips(path, readText(path))]));

test("the focus and skip finder reads focus, skip and todo in every form it can be written", () => {
  const kinds = (body: string) =>
    findFocusAndSkips("a.test.ts", `import { test, describe, it, beforeEach } from "node:test";\n${body}`).map((hit) => hit.kind);
  const forms: [string, FocusKind][] = [
    [`test.only("a", () => {});`, "only"],
    [`it.only("a", () => {});`, "only"],
    [`describe.only("a", () => {});`, "only"],
    [`test["only"]("a", () => {});`, "only"],
    [`test("a", { only: true }, () => {});`, "only"],
    [`const focused = it.only; focused("a", () => {});`, "only"],
    [`const { only } = test;`, "only"],
    [`(<any>test).only("a", () => {});`, "only"],
    [`(test as any).only("a", () => {});`, "only"],
    [`let d; d = test; d.only("a");`, "only"],
    [`let d; d ??= describe; d.only("a", () => {});`, "only"],
    [`const [r] = [test]; r.only("a");`, "only"],
    [`let r; [r] = [it]; r.only("a");`, "only"],
    [`const o = { run: test }; o.run.only("a");`, "only"],
    [`const o = { test }; o.test.only("a");`, "only"],
    [`const o = { run: test }; const d = o.run; d.only("a");`, "only"],
    [`test("a", async (t) => { t.runOnly(true); });`, "only"],
    [`test.skip("a", () => {});`, "skip"],
    [`test("a", { skip: true }, () => {});`, "skip"],
    [`const o = { skip: true }; test("a", o || {}, () => {});`, "skip"],
    [`const o = { only: true }; test("a", o ?? {}, () => {});`, "only"],
    [`const o = { todo: true }; test("a", { ...(o || {}) }, () => {});`, "todo"],
    [`test("a", process.env.X && { skip: true } || {}, () => {});`, "skip"],
    [`test.describe.skip("a", () => {});`, "skip"],
    [`test("a", { ["skip"]: true }, () => {});`, "skip"],
    [`test("a", { [\`only\`]: true }, () => {});`, "only"],
    [`test("a", { ["todo" as const]: "later" }, () => {});`, "todo"],
    [`test("a", { skip: process.env.X ? false : "no X", timeout: 5 }, () => {});`, "skip"],
    [`const skip = !process.env.X; test("a", { skip }, () => {});`, "skip"],
    [`const options = { skip: "later" }; test("a", options, () => {});`, "skip"],
    [`const base = { skip: true }; test("a", { ...base }, () => {});`, "skip"],
    [`test("a", process.env.X ? {} : { skip: true }, () => {});`, "skip"],
    [`const suite = process.env.X ? describe : describe.skip;`, "skip"],
    [`beforeEach((t) => t.skip());`, "skip"],
    [`test("a", async (context) => { await context.test("b", (sub) => sub.skip("why")); });`, "skip"],
    [`test("a", async ({ skip }) => skip());`, "skip"],
    [`const body = (t) => t.skip(); test("a", body);`, "skip"],
    [`test.todo("a");`, "todo"],
    [`test("a", { todo: "later" }, () => {});`, "todo"],
    [`test("a", (t) => { t.todo(); });`, "todo"],
    [`test.fixme("a", () => {});`, "fixme"],
    [`test.describe.fixme("a", () => {});`, "fixme"],
    [`test.fail("a", () => {});`, "expected-failure"],
    [`test("a", async ({ page }, info) => { info.fixme(); });`, "fixme"],
    [`test("a", async ({ page }) => { test.info().skip(); });`, "skip"],
  ];
  for (const [body, kind] of forms) assert.deepEqual(kinds(body), [kind], body);
  // A body that registers itself, or one that registers it back, is read once on the way down.
  for (const body of [
    `async function check(t) { if (t.name === "root") await t.test("leaf", check); t.skip(); }\ntest("root", check);`,
    `const a = (t) => t.test("b", b); const b = (t) => { t.test("a", a); t.skip(); };\ntest("root", a);`,
  ]) {
    assert.deepEqual(kinds(body), ["skip"], body);
  }
  // An imported name is followed under any local name, and options that cannot be read are refused.
  assert.deepEqual(
    findFocusAndSkips("b.test.ts", `import { test as check } from "node:test";\ncheck.only("a", () => {});`).map((hit) => hit.kind),
    ["only"],
  );
  assert.deepEqual(
    findFocusAndSkips("c.spec.ts", `import * as runner from "node:test";\nrunner.test.skip("a");`).map((hit) => hit.kind),
    ["skip"],
  );
  for (const body of [
    `import { pg } from "./x.ts"; test("a", pg, () => {});`,
    `test("a", needs("pg"), () => {});`,
    // A key that is computed, and no literal, could be `skip`.
    `test("a", { [key]: true }, () => {});`,
    `const key = "skip"; test("a", { [key]: true }, () => {});`,
    `test("a", { ["sk" + "ip"]: true }, () => {});`,
    // The same unreadable objects on a call that declares a test.
    `test("a", { ...devices["iPhone 13"] }, () => {});`,
    `test.describe("a", options, () => {});`,
    // Either side of `||` and `??` can be the value.
    `test("a", needs("pg") || {}, () => {});`,
    `test("a", host.options ?? { timeout: 1 }, () => {});`,
    // What `extend` returns, or a property of that name, declares a test like any other.
    `test.extend(fx)("a", options, () => {});`,
    `test.extend(fx)("a", { [key]: true }, () => {});`,
    `const o = { use: test }; o.use("a", { [key]: true }, () => {});`,
    `const o = { extend: test }; o.extend("a", { [key]: true }, () => {});`,
  ]) {
    assert.deepEqual(kinds(body), ["opaque-options"], body);
  }
  assert.deepEqual(kinds(`test("a", { ["skip"]: false, ["timeout"]: 5, [1]: 2 }, () => {});`), []);
});

test("the focus and skip finder leaves words that are not the test API alone", () => {
  const clean = `
    import { test } from "node:test";
    // test.only("a") in a comment, and test.skip too
    const text = 'it.only("a", { skip: true })';
    const decision = { skip: "CONFLICTED" };
    const holder = { run: test, queue: new Queue() };
    holder.queue.skip();
    const [first, second] = [test, new Queue()];
    second.skip();
    let later;
    later = new Queue();
    later.only();
    assert.fail(decision.skip);
    const limit = 5;
    test("skip only todo", { timeout: limit, concurrency: false }, async (t) => {
      const queue = new Queue({ skip: 1 });
      queue.skip();
      await t.test("b", { skip: false }, () => assert.equal(input.skip?.(1), undefined));
    });
    // These take fixtures and settings, none of which can skip or focus a test.
    test("off", { skip: false as const, only: (false), todo: undefined as never }, () => {});
    test("off", { skip: false satisfies boolean }, () => {});
    test.use({ [name]: 1 });
    test.extend({ [fixture]: async ({}, use) => use(1) });
    test.describe.configure({ [key]: "serial" });
    test.use({ ...devices["iPhone 13"] });
    test.use(options);
    test.use({ ...options, ...device() });
    base.extend(fixtures).extend({ ...more.fixtures });
    test.describe.configure(process.env.CI ? settings() : { ...serial });
  `;
  assert.deepEqual(findFocusAndSkips("a.test.ts", clean), []);
});

test("the focus and skip finder follows a test function through a local re-export", () => {
  const fixtures: Record<string, string> = {
    "tests/fixture.ts": `export { test, test as check } from "node:test";\nexport const proxy = {};`,
    "tests/browser/fixtures.ts": `import { test as base } from "@playwright/test";\nexport const test = base.extend({});\nexport default base.extend({});`,
    "tests/chain.ts": `export * from "./fixture.ts";`,
    "tests/namespace.ts": `export * as ns from "node:test";`,
    "tests/renamed.ts": `export * as ns from "./fixture.ts";`,
    "tests/local.mjs": `import { it } from "node:test";\nconst spec = it;\nexport { spec };`,
  };
  const kinds = (body: string) => findFocusAndSkips("tests/a.test.ts", body, (path) => fixtures[path]).map((hit) => hit.kind);
  const forms: [string, FocusKind][] = [
    [`import { test as t } from "./fixture";\nt.only("a", () => {});`, "only"],
    [`import { check } from "./fixture.js";\ncheck("a", { skip: true }, () => {});`, "skip"],
    [`import { test as t } from "./browser/fixtures";\nt.fixme("a", () => {});`, "fixme"],
    [`import t from "./browser/fixtures";\nt.only("a", () => {});`, "only"],
    [`import * as f from "./fixture";\nf.test.skip("a");`, "skip"],
    [`import { test as t } from "./chain";\nt.todo("a");`, "todo"],
    [`import { spec as s } from "./local.mjs";\ns.only("a");`, "only"],
    [`const { test: t } = require("node:test");\nt.only("a", () => {});`, "only"],
    [`const runner = await import("node:test");\nrunner.test.only("a");`, "only"],
    [`import { mergeTests, test as base } from "@playwright/test";\nconst t = mergeTests(base, base);\nt.only("a", () => {});`, "only"],
    [`import { skip as later } from "node:test";\nlater("a", () => {});`, "skip"],
    [`import nt = require("node:test");\nnt.only("a", () => {});`, "only"],
    [`import { ns } from "./namespace";\nns.test.only("a");`, "only"],
    [`import { ns } from "./namespace";\nconst d = ns.describe;\nd.skip("a");`, "skip"],
    [`import { ns } from "./renamed";\nns.check.only("a");`, "only"],
    [`import * as all from "./namespace";\nall.ns.test.only("a");`, "only"],
    [`const runner = require("node:test");\nconst t = runner.test;\nt.only("a");`, "only"],
  ];
  for (const [body, kind] of forms) assert.deepEqual(kinds(body), [kind], body);
  // A modifier keeps its kind through a load at run time and through another name.
  for (const body of [
    `const { skip: later } = await import("node:test");\nlater("a", () => {});`,
    `const { skip: later } = require("node:test");\nlater("a", () => {});`,
  ]) {
    assert.ok(kinds(body).includes("skip"), body);
  }
  assert.deepEqual(kinds(`import { skip } from "node:test";\nconst later = skip;\nconst last = later;\nlast("a", () => {});`), ["skip"]);
  assert.deepEqual(kinds(`const { join: later } = await import("node:path");\nlater("a", "b");`), []);
  // Something else the same module exports is not a test function.
  assert.deepEqual(kinds(`import { proxy } from "./fixture";\nproxy.fail("x");`), []);
  assert.deepEqual(kinds(`import { ns } from "./renamed";\nns.proxy.fail("x");`), []);
});

test("outside test files, a name is a test function only when a test framework gave it", () => {
  const kinds = (path: string, body: string) => findFocusAndSkips(path, body).map((hit) => hit.kind);
  const data = `const it = { skip: (n: number) => n };\nit.skip(2);\nconst suite = { only: 1 };\nconsole.log(suite.only);\ndescribe.skip("x");`;
  assert.deepEqual(kinds("apps/web/lib/iterator.ts", data), []);
  assert.deepEqual(kinds("packages/x/src/a.ts", `import { it } from "node:test";\nit.only("a");`), ["only"]);
  assert.deepEqual(kinds("tests/helpers/x.ts", `it.only("a");`), ["only"]);
  assert.deepEqual(kinds("examples/x/a.spec.ts", `test.only("a");`), ["only"]);
});

test("no test is focused, and only the listed tests are skipped", () => {
  assert.ok(codeFiles.length > 200, `code files found: ${codeFiles.length}`);
  const { unlisted, stale } = compareWithAllowlist(scanFocus(codeFiles), allowedSkips);
  assert.deepEqual(
    unlisted,
    [],
    "AGENTS.md, Checks stay honest: a focused test silently drops the others, and a skipped test checks " +
      "nothing. Remove it. A suite that cannot run without an outside service goes in allowedSkips with its reason.",
  );
  assert.deepEqual(stale, [], "the skip allowlist only shrinks");
  assert.equal(allowedSkips.filter(([, kind]) => kind === "only").length, 0, "a focused test is never allowed");
});

test("an allowlist entry covers its count and no more, and a stale one is reported", () => {
  const found = new Map([["a.test.ts", [{ line: 1, kind: "skip" as const, text: "x" }, { line: 2, kind: "skip" as const, text: "y" }]]]);
  assert.deepEqual(compareWithAllowlist(found, [["a.test.ts", "skip", 2, "r"]]), { unlisted: [], stale: [] });
  assert.match(compareWithAllowlist(found, [["a.test.ts", "skip", 1, "r"]]).unlisted.join(), /2 found, 1 allowed/);
  assert.match(compareWithAllowlist(found, [["a.test.ts", "skip", 3, "r"]]).stale.join(), /says 3, the file has 2/);
  assert.match(compareWithAllowlist(found, []).unlisted.join(), /a\.test\.ts:1: x/);
});

test("an entry that names its subjects is not satisfied by another one in the same file", () => {
  const skip = (line: number, subject: string) => ({ line, kind: "skip" as const, text: "x", subject });
  const found = new Map([["a.test.ts", [skip(1, "first"), skip(2, "second")]]]);
  assert.deepEqual(compareWithAllowlist(found, [["a.test.ts", "skip", ["second", "first"], "r"]]), { unlisted: [], stale: [] });
  const swapped = compareWithAllowlist(found, [["a.test.ts", "skip", ["first", "third"], "r"]]);
  assert.match(swapped.unlisted.join(), /a\.test\.ts:2: x \[second\]/);
  assert.match(swapped.stale.join(), /names `third`/);
  // One name covers one finding.
  assert.match(compareWithAllowlist(found, [["a.test.ts", "skip", ["first"], "r"]]).unlisted.join(), /\[second\]/);
});

test("a skip is named by its test's title, or by its reason outside a test", () => {
  const subjects = (body: string) =>
    findFocusAndSkips("a.test.ts", `import { test, describe, beforeEach } from "node:test";\n${body}`).map((hit) => hit.subject);
  const forms: [string, string][] = [
    [`test("a name", { skip: true }, () => {});`, "a name"],
    [`test(name + " image", { skip: true }, () => {});`, `name + " image"`],
    [`describe.skip("a suite", () => {});`, "a suite"],
    [`test("outer", () => { test.skip(flag, "375px only"); });`, "outer"],
    [`test("outer", (t) => { t.skip("why"); });`, "outer"],
    [`beforeEach((t) => t.skip("why"));`, "why"],
  ];
  for (const [body, subject] of forms) assert.deepEqual(subjects(body), [subject], body);
});

// --- A browser test that sets its own page size runs once for each browser -------------------

const browserSpecs = trackedFiles.filter((path) => /^tests\/browser\/.*\.spec\.ts$/.test(path));

// Observing (docs/VERIFICATION.md): a copy that runs costs time and hides nothing. The other direction blocks at once: a
// wrong tag drops a run that nothing else makes, and to refuse it blocks no work, because the test runs without the tag.
const untaggedCopyMode: Mode = "observe";

const browserEngines = ["chromium", "firefox", "webkit"];
const desktopProjects = browserEngines.map((engine) => `${engine}-desktop`);

test("the projects of the browser suite differ in the browser and the page size only, and leave out nothing but @own-size", () => {
  // A mobile run of a test that sets its own size is a copy only while this holds. A filter would take a test out of the
  // list that the next test reads.
  const { testDir, testMatch, projects, ...rest } = browserConfig;
  assert.deepEqual({ testDir, testMatch }, { testDir: ".", testMatch: "*.spec.ts" });
  for (const filter of ["grep", "grepInvert", "testIgnore", "shard", "tsconfig"]) assert.ok(!(filter in rest), `${filter} for the whole suite`);
  assert.deepEqual(
    projects,
    browserEngines.flatMap((browserName) => [
      { name: `${browserName}-desktop`, use: { browserName, viewport: { width: 1440, height: 900 } } },
      { name: `${browserName}-mobile`, grepInvert: /@own-size/, use: { browserName, viewport: { width: 375, height: 812 } } },
    ]),
  );
});

test("only a browser test whose mobile run copies its desktop run leaves the mobile projects", () => {
  // What Playwright will run, so a tag on a group, in a title or in a constant counts as well. `--list` starts no browser.
  const suite = ["test", "-c", "tests/browser/playwright.config.ts", "--list", "--reporter=list"];
  const listed = projectsOf(execFileSync("node_modules/.bin/playwright", suite, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  const helpers = trackedFiles.filter((path) => /^tests\/browser\/(?!playwright\.config).*(?<!\.spec)\.ts$/.test(path)).map(readText);
  assert.ok(helpers.length > 0, "the helpers of the specs");
  const found = browserSpecs.flatMap((path) =>
    findBrowserTests(path, readText(path), helpers).map((entry) => ({ place: `${path.replace("tests/browser/", "")}:${entry.line}`, ...entry })),
  );
  assert.ok(found.length > 150, `browser tests found: ${found.length}`);
  const places = new Set([...listed.values()].map((entry) => entry.place));
  assert.deepEqual(found.filter((entry) => !places.has(entry.place)), [], "These tests run in no project.");
  const copies = new Set(found.filter((entry) => entry.ownSize).map((entry) => entry.place));
  const everywhere = desktopProjects.length * 2;
  assert.deepEqual(
    [...listed].filter(([, { place, projects }]) => {
      if (projects.length === everywhere) return false;
      return !copies.has(place) || !desktopProjects.every((project) => projects.includes(project));
    }),
    [],
    "These tests run only in the projects named, and the runs left out are not copies of those. Remove the @own-size tag, " +
      "or set the size as the first thing the test does with the page, and read neither the size nor the project, nor open another page.",
  );
  const twice = new Set([...listed.values()].filter((entry) => entry.projects.length === everywhere).map((entry) => entry.place));
  judge(
    untaggedCopyMode,
    "browser-test-copies",
    found.filter((entry) => entry.ownSize && twice.has(entry.place)).map((entry) => `${entry.place} ${entry.title}`),
    'This test sets its own page size first, so its mobile run repeats the desktop one. Give it { tag: "@own-size" }.',
  );
});

test("the reader of Playwright's list keeps apart the tests that a loop writes on one line", () => {
  const line = (project: string, title: string) => `  [${project}] › x.spec.ts:9:3 › a group › ${title}`;
  const list = ["Listing tests:", line("a-desktop", "one"), line("a-desktop", "two"), line("a-mobile", "one"), "Total: 3 tests in 1 file"];
  assert.deepEqual([...projectsOf(list.join("\n"))], [
    ["x.spec.ts:9:3 › a group › one", { place: "x.spec.ts:9", projects: ["a-desktop", "a-mobile"] }],
    ["x.spec.ts:9:3 › a group › two", { place: "x.spec.ts:9", projects: ["a-desktop"] }],
  ]);
});

test("the own-size finder takes only a test that nothing but its own size can reach", () => {
  const own = (code: string) => findBrowserTests("a.spec.ts", `import { test } from "@playwright/test";\n${code}`).map((entry) => entry.ownSize);
  const size = "await page.setViewportSize({ width: 375, height: 812 });";
  for (const body of [
    `${size} await page.goto("./");`,
    `await stub(); ${size} await page.goto("./");`,
    `for (const width of [1440, 375]) { await page.setViewportSize({ width, height: 800 }); await page.goto("./"); }`,
  ]) {
    assert.deepEqual(own(`test("a", async ({ page }) => { ${body} });`), [true], body);
  }
  for (const body of [
    `await page.goto("./"); ${size}`,
    `await open(page); ${size}`,
    `if (wide) ${size} await page.goto("./");`,
    `for (const width of widths) { await page.setViewportSize({ width, height: 800 }); }`,
    `for (const width of []) { await page.setViewportSize({ width, height: 800 }); }`,
    `const later = async () => { ${size} }; await page.goto("./");`,
    `page.setViewportSize({ width: 375, height: 812 }); await page.goto("./");`,
    `await page.setViewportSize({ width: page.viewportSize()!.width, height: 812 });`,
    `${size} await page.goto("./"); if (page.viewportSize()!.width > 700) return;`,
    `${size} const other = await page.context().newPage();`,
    `${size} const other = page.waitForEvent("popup");`,
    `${size} if (test.info().project.name.endsWith("-mobile")) return;`,
    `await page.goto("./");`,
  ]) {
    assert.deepEqual(own(`test("a", async ({ page }) => { ${body} });`), [false], body);
  }
  // The project, and a page of its size, also come as an argument.
  for (const parameters of ["{ page }, info", "{ page, context }", "{ page, browser }", "{ page, viewport }", "{ page: other }", "fixtures"]) {
    assert.deepEqual(own(`test("a", async (${parameters}) => { ${size} });`), [false], parameters);
  }
  // What a helper does counts, in the spec or in a module it shares, also through another helper.
  const opens = `const open = (page) => page.context().newPage();\nasync function twice(page) { await open(page); }`;
  const calls = `test("a", async ({ page }) => { ${size} await twice(page); });`;
  assert.deepEqual(own(`${opens}\n${calls}`), [false]);
  assert.deepEqual(findBrowserTests("a.spec.ts", calls, [`export ${opens.replace("async function", "export async function")}`]).map((entry) => entry.ownSize), [false]);
  assert.deepEqual(own(`async function twice(page) { await page.goto("./"); }\n${calls}`), [true]);
  // A hook that may open a page before the test sets the size.
  assert.deepEqual(own(`test.beforeEach(async ({ page }) => { await page.goto("./"); });\ntest("a", async ({ page }) => { ${size} });`), [false]);
  for (const hook of ["test.beforeEach(openHome);", 'test.beforeEach("opens", openHome);', "test.beforeAll(hooks.openHome);", "test.beforeEach(withPage(openHome));"]) {
    assert.deepEqual(own(`async function openHome({ page }) { await page.goto("./"); }\n${hook}\ntest("a", async ({ page }) => { ${size} });`), [false], hook);
  }
  assert.deepEqual(own(`test.beforeEach(async ({ page }) => { await stubApi(page, {}); });\ntest("a", async ({ page }) => { ${size} });`), [true]);
});

// --- Checks stay honest: no sleep and no retry ------------------------------------------------

// Observing (docs/VERIFICATION.md): the finder judges by shape (what a timer's callback does, what
// a loop's condition and exits read), and a new legitimate shape would otherwise block correct
// work. Enforce once its reports over ten pull requests show no such case.
const waitRuleMode: Mode = "observe";

const apiBackoff = "waits as long as the API's Retry-After asks, a bounded number of times, as the agent loop does";
const nothingHappens = "a window in which nothing must happen: no event marks its end";
const allowedWaits: readonly Allowed<WaitKind>[] = [
  ["tests/agents-runtime.test.ts", "fixed-wait", 1, "a fake role that is slow on purpose, to stop the agent during its tick"],
  ["tests/agents-watch.test.ts", "fixed-wait", 3, "fake sources that answer slowly or in a set order"],
  ["tests/alerts.test.ts", "fixed-wait", 2, "orders two queued jobs by time, and " + nothingHappens],
  ["tests/alpha-lifecycle.test.ts", "fixed-wait", 3, "lets late callbacks and a hanging request run; after a stop, " + nothingHappens],
  ["tests/anvil/agents-market-roles.test.ts", "retry-loop", 1, apiBackoff],
  ["tests/anvil/agents-market-roles.test.ts", "fixed-wait", 1, "long enough for a paused heartbeat to have mined: " + nothingHappens],
  ["tests/anvil/agents-resolution-roles.test.ts", "retry-loop", 3, apiBackoff + "; the index wait; a timestamp a heartbeat block can overtake"],
  ["tests/anvil/agents-resolution-roles.test.ts", "fixed-wait", 1, "ticks spread over time that must send nothing"],
  ["tests/anvil/agents-session.test.ts", "fixed-wait", 2, "aligns with a wall-clock second and delays a submission, to force a gas checkpoint"],
  ["tests/anvil/client-agent-restart.test.ts", "fixed-wait", 1, nothingHappens],
  ["tests/anvil/client-agent-uncertain-fill.test.ts", "fixed-wait", 1, nothingHappens],
  ["tests/browser/home.spec.ts", "fixed-wait", 1, nothingHappens],
  ["tests/browser/live-market.spec.ts", "fixed-wait", 1, nothingHappens + " (a stale answer must not replace the page)"],
  ["tests/browser/playwright.config.ts", "retries-setting", 1, "one retry in CI, reported as flaky (docs/VERIFICATION.md, not enforced yet)"],
  ["tests/browser/spine.spec.ts", "fixed-wait", 1, "paces scrolling so that a scroll-driven animation sees each position"],
  ["tests/cdp/cdp-wallet.test.ts", "retry-loop", 1, apiBackoff],
  ["tests/cdp/fixtures/leak.mjs", "fixed-wait", 1, "a fixture that must stay alive until its unhandled rejection kills it"],
  ["tests/helpers/anvil.ts", "retry-loop", 1, "polls a starting Anvil until it answers, with a bound"],
  ["tests/helpers/rpc-fault-proxy.ts", "fixed-wait", 1, "injects the fault under test: an answer that arrives late"],
  ["tests/indexer-config.test.ts", "fixed-wait", 1, "past the request timeout, the signal must still not be aborted"],
  ["tests/llm-agent-tools.test.ts", "fixed-wait", 1, "a fake receipt that takes time, so that parallel writes can overlap"],
  ["tests/postgres/chain-indexer.test.ts", "retry-loop", 1, "DROP DATABASE waits out backends that are still exiting, that error only"],
  ["tests/worker-runtime.test.ts", "fixed-wait", 3, nothingHappens + "; a handler slow enough for a heartbeat"],
];

test("the wait and retry finder reports fixed waits and retries in every form", () => {
  const kinds = (body: string) => findWaitsAndRetries("a.test.ts", body).map((hit) => hit.kind);
  const timers = `import { setTimeout as delay, scheduler } from "node:timers/promises";\nimport timers from "node:timers/promises";\n`;
  const sleep = `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n`;
  for (const body of [
    `await new Promise((r) => setTimeout(r, 100));`,
    `await new Promise((resolve) => { setTimeout(() => resolve(1), 100); });`,
    `${timers}await delay(5);`,
    `${timers}await timers.setTimeout(5);`,
    `${timers}await scheduler.wait(5);`,
    `${sleep}await sleep(5);`,
    `${sleep}const settle = () => sleep(25);\nawait settle();`,
    `async function pause() { await new Promise((r) => setTimeout(r, 9)); }\nawait pause();`,
    `const wait = promisify(setTimeout);\nawait wait(5);`,
    `await page.waitForTimeout(300);`,
    `Atomics.wait(cell, 0, 0, 100);`,
    `${sleep}for (let i = 0; i < 3; i++) { await run(); await sleep(10); }`,
    `${sleep}for (const x of items) await sleep(10);`,
  ]) {
    assert.deepEqual(kinds(body), ["fixed-wait"], body);
  }
  for (const body of [
    `for (;;) { try { return await run(); } catch (error) { if (!busy(error)) throw error; } }`,
    `for (let i = 0; i < 5; i++) { try { await send(); break; } catch {} }`,
    `${sleep}while (!up) { try { up = await ping(); } catch { await sleep(50); } }`,
    `for (const attempt of [1, 2, 3]) { try { return await run(); } catch {} }`,
  ]) {
    assert.deepEqual(kinds(body), ["retry-loop"], body);
  }
  for (const body of [`test.describe.configure({ retries: 2 });`, `const c = { maxRetries: 3 };`, `http(url, { retryCount: 1 });`]) {
    assert.deepEqual(kinds(body), ["retries-setting"], body);
  }
});

test("the wait and retry finder lets timeouts, deadlines and polling pass", () => {
  const clean = `
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // await sleep(5) in a comment; "await sleep(5)" in a string
    const text = "await sleep(5)";
    setTimeout(() => controller.abort(), 20);
    await new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 5000));
    await new Promise((resolve) => { child.once("exit", resolve); setTimeout(() => resolve("late"), 5); });
    await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
    await Promise.race([done, sleep(5000)]);
    while (!ready()) await sleep(5);
    for (let i = 0; i < 600 && !seen(); i++) await sleep(5);
    for (let i = 0; i < 100; i++) { if (await ok()) return; await sleep(5); }
    for (;;) { if (await ok()) break; if (Date.now() > deadline) throw new Error("x"); await sleep(5); }
    for (const field of fields) { try { return read(error, field); } catch {} }
    while (running) { try { await sync(); } catch (error) { failed = error; return; } await sleep(5); }
    run({ sleep: async (ms) => void slept.push(ms), retries: 0, maxRetries: 0, retry: 900n });
    await input.sleep(5);
  `;
  assert.deepEqual(findWaitsAndRetries("a.test.ts", clean), []);
});

test("an observing rule reports and passes; an enforcing one fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "conventions-observe-"));
  try {
    const summary = join(dir, "summary.md");
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    judge("observe", "r", [], "advice", print, summary);
    assert.equal(existsSync(summary), false, "nothing to report writes nothing");
    judge("observe", "r", ["a.ts:1"], "advice", print, summary);
    assert.deepEqual(lines, ["OBSERVE r (would fail when enforced): a.ts:1", "OBSERVE r: advice"]);
    assert.match(readText(summary), /r would fail[^]*advice[^]*a\.ts:1/);
    assert.throws(() => judge("enforce", "r", ["a"], "advice"), /advice/);
    judge("enforce", "r", [], "advice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tests do not sleep or retry, apart from the listed cases", () => {
  const testFiles = codeFiles.filter((path) => path.startsWith("tests/"));
  assert.ok(testFiles.length > 150, `test files found: ${testFiles.length}`);
  const found = new Map(testFiles.map((path) => [path, findWaitsAndRetries(path, readText(path))]));
  const { unlisted, stale } = compareWithAllowlist(found, allowedWaits);
  judge(
    waitRuleMode,
    "test-waits",
    [...unlisted, ...stale],
    "AGENTS.md, Checks stay honest: a test waits for the state it needs (a polling loop with a deadline), " +
      "not for a time, and does not run the operation again until it passes. A case that must, goes in " +
      "allowedWaits with its reason; that list only shrinks.",
  );
});

// --- Paths named in the repository's text exist -----------------------------------------------

// Observing (docs/VERIFICATION.md): what reads as a path is a judgement, and a branch name, a file
// of another project or a name written at run time can read as one. Enforce once ten pull requests
// report no such case. The trigger patterns and CODEOWNERS below are exact, and block.
const docPathRuleMode: Mode = "observe";

// Not scanned: plans and specs describe files that are still to be written.
const plannedFileDocs = /^docs\/superpowers\/(plans|specs)\//;

// Files written at run time that documents name by their bare name; .gitignore cannot say where.
const generatedNames = new Map([
  ["HANDOFF.md", "a working note in the git-ignored handoff folder"],
  ["approval.json", "the owner's approval file for a paid model run, written by hand and not committed"],
  ["markets/live/index.html", "a page of the static web export"],
  ["phase-invariants.json", "written by the Q13 full run"],
  ["phase-strategies.json", "written by the Q13 full run"],
  ["run.json", "converted demo run; only the invented sample is committed"],
  ["run/summary.json", "written by the agent fleet's run"],
  ["scripts/q13/llm/approval.json", "the same approval file by its path"],
  ["state.json", "a reference agent's saved state"],
]);

// What the check reads as a path of this repository and is not one. A count only goes down.
const deadReferences: readonly Allowed<PathKind>[] = [
  ["docs/FLEET_TESTNET_RUN_DELIVERY.md", "missing-path", 2, "two files of the separate fleet repository, ivcained/blink-agent-fleet"],
];

const lineCounts = new Map<string, number>();
const thisRepo: Repo = {
  files: trackedFiles,
  ignored: (paths) => gitIgnored(paths),
  lines: (path) => {
    if (!lineCounts.has(path)) lineCounts.set(path, readText(path).split("\n").length);
    return lineCounts.get(path)!;
  },
};

test("a reference to a missing file, or past the end of one, is reported", () => {
  const repo: Repo = {
    files: ["apps/a/src/x.ts", "apps/a/src/y.ts", "docs/A.md", "scripts/check-one.mjs"],
    ignored: (paths) => new Set(paths.filter((path) => path.startsWith("apps/a/out/"))),
    lines: () => 10,
  };
  const found = (body: string, doc = "docs/A.md") =>
    brokenReferences(doc, body, repo, new Set(["state.json"])).map((hit) => `${hit.kind} ${hit.text}`);
  assert.deepEqual(found("see `apps/a/src/gone.ts`"), ["missing-path apps/a/src/gone.ts"]);
  assert.deepEqual(found("see `gone.ts` and `apps/a/src/{x,z}.ts`"), ["missing-path gone.ts", "missing-path apps/a/src/{x,z}.ts"]);
  assert.deepEqual(found("`scripts/gone-*`"), ["missing-path scripts/gone-*"]);
  assert.deepEqual(found("[x](../apps/a/gone.md) and [y](B.md#part)"), ["missing-path ../apps/a/gone.md", "missing-path B.md#part"]);
  assert.deepEqual(found("`apps/a/src/x.ts:11`, `x.ts:3-12`"), [
    "line-out-of-range apps/a/src/x.ts:11",
    "line-out-of-range x.ts:3-12",
  ]);
  assert.deepEqual(
    found(
      "`apps/a/src/x.ts`, `apps/a/`, `x.ts:10`, `src/y.ts`, `apps/a/src/{x,y}.ts`, `scripts/check-*`, " +
        "`apps/a/out/app.js`, `state.json`, `/v1/markets`, `@blink/client`, `<name>.json`, `.ts`, `a/b`, " +
        "`pnpm test`, [s](https://example.com/a.md), [h](#part), [ok](A.md)\n```\n`apps/gone.ts`\n```",
    ),
    [],
  );
});

test("the end of a range of names, or an option, is not a path", () => {
  const repo: Repo = { files: ["tests/g1.test.ts", "docs/A.md"], ignored: () => new Set(), lines: () => 1 };
  const found = (body: string) => brokenReferences("docs/A.md", body, repo).map((hit) => hit.text);
  assert.deepEqual(found("`tests/g1.test.ts` to `-g4.test.ts`, `-c.json`, `--x.yaml`"), []);
  // A directory, a dash inside the name and a link each keep their meaning.
  assert.deepEqual(found("`tests/-g4.test.ts`, `gone-g4.test.ts`, `./-g4.test.ts`, [x](-g4.test.ts)"), [
    "tests/-g4.test.ts",
    "gone-g4.test.ts",
    "./-g4.test.ts",
    "-g4.test.ts",
  ]);
});

test("a code block is closed only by its own fence, with nothing after it", () => {
  const repo: Repo = { files: ["docs/A.md"], ignored: () => new Set(), lines: () => 1 };
  const found = (body: string) => brokenReferences("docs/A.md", body, repo).map((hit) => hit.line);
  assert.deepEqual(found("```\n```ts\n`apps/in.ts`\n```\n`apps/out.ts`"), [5]);
  // Backticks after the run make it inline code, not a fence.
  assert.deepEqual(found("```pnpm check``` passes.\n`apps/out.ts`"), [2]);
  assert.deepEqual(found("````\n```\n~~~~\n`apps/in.ts`\n````  \n`apps/out.ts`"), [6]);
});

test("only the .gitignore files of the repository excuse a missing path", () => {
  const checkout = mkdtempSync(join(tmpdir(), "ignored-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: checkout });
    writeFileSync(join(checkout, ".gitignore"), "out/\n*.log\n!keep.log\n");
    writeFileSync(join(checkout, ".git/info/exclude"), "local.ts\nkeep.log\n");
    const found = gitIgnored(["out/a.js", "a.log", "keep.log", "local.ts", "src/b.ts"], checkout);
    assert.deepEqual([...found].sort(), ["a.log", "out/a.js"]);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("paths in prose and CODEOWNERS patterns that match nothing are reported", () => {
  const repo: Repo = { files: ["tests/a.test.ts", "scripts/check-one.mjs"], ignored: () => new Set(), lines: () => 1 };
  assert.deepEqual(pathsInProse("Evidence: tests/a.test.ts and tests/gone.test.ts (pnpm test).", repo), [
    "tests/a.test.ts",
    "tests/gone.test.ts",
  ]);
  const owners = "# c\n/scripts/check-*  @o\n/tests/  @o\n/tests/a.test.ts @o\n/gone/  @o\n/scripts/no-*  @o\n";
  assert.deepEqual(deadOwnerPatterns(owners, repo.files), ["/gone/", "/scripts/no-*"]);
  // As in .gitignore: a slash inside a pattern anchors it to the root, `**/` can be no directory,
  // and a name with no slash, or with one at its end only, matches at any depth.
  const tree = [".nvmrc", "docs/x.md", "sub/docs/y.md", "a/logs/f", "b/c/d.ts"];
  const patterns = (lines: string[]) => deadOwnerPatterns(lines.map((line) => `${line} @o`).join("\n"), tree);
  assert.deepEqual(patterns([".nvmrc", "docs/x.md", "**/.nvmrc", "**/logs", "b/**/d.ts", "b/**/c/", "logs/", "y.md", "*.md", "a/logs/"]), []);
  assert.deepEqual(patterns(["docs/y.md", "c/d.ts", "c/*"]), ["docs/y.md", "c/d.ts", "c/*"]);
});

test("the paths that Markdown names exist, apart from the recorded dead references", () => {
  const markdown = trackedFiles.filter((path) => path.endsWith(".md") && !plannedFileDocs.test(path));
  assert.ok(markdown.length > 50, `markdown files scanned: ${markdown.length}`);
  const generated = new Set(generatedNames.keys());
  const found = new Map(markdown.map((path) => [path, brokenReferences(path, readText(path), thisRepo, generated)]));
  const { unlisted, stale } = compareWithAllowlist(found, deadReferences);
  const unused = [...generatedNames.keys()].filter((name) => !markdown.some((path) => readText(path).includes("`" + name + "`")));
  judge(
    docPathRuleMode,
    "documentation-paths",
    [...unlisted, ...stale, ...unused.map((name) => `generatedNames: no document names ${name}: remove it`)],
    "A path named in a document must exist, and a line number must be inside the file. Fix the " +
      "reference; a name written at run time goes in generatedNames.",
  );
});

// A trigger that guards a place where no file is tracked yet.
const emptyTriggers = new Set(["check-still-fails ^\\.claude\\/(?!skills\\/)"]);

test("the reliability checks and CODEOWNERS name files that exist", () => {
  const dead: string[] = [];
  // Which words of a sentence are paths is a judgement, so these only report.
  const named: string[] = [];
  for (const check of reliabilityChecks) {
    for (const pattern of check.paths) {
      const key = `${check.id} ${pattern.source}`;
      const matched = trackedFiles.some((path) => pattern.test(path));
      if (matched === emptyTriggers.has(key)) dead.push(`${key}: ${matched ? "now matches: remove the exception" : "matches no file"}`);
    }
    for (const text of [check.title, check.check, ...check.sources.map((source) => source.note)]) {
      for (const path of pathsInProse(text, thisRepo)) {
        if (!trackedFiles.includes(path)) named.push(`${check.id} names ${path}`);
      }
    }
  }
  assert.deepEqual(dead, [], "scripts/reliability-checks.mjs points at files that do not exist");
  assert.deepEqual(deadOwnerPatterns(readText(".github/CODEOWNERS"), trackedFiles), [], "CODEOWNERS patterns match no file");
  judge(docPathRuleMode, "documentation-paths", named, "scripts/reliability-checks.mjs names a file that does not exist");
});

// --- The pull request template ----------------------------------------------------------------

// Here and not beside the script's other tests: a template-only pull request runs only this file.
test("the pull request template still has the sections its description check reads", () => {
  const template = readText(".github/pull_request_template.md");
  for (const heading of ["Verification", "Review"]) {
    assert.match(template, new RegExp(`^## ${heading}$`, "m"), `scripts/check-pr-description.ts reads "${heading}"`);
  }
  assert.match(template, /^\| Command \| Result \|$/m, "the verification table");
  assert.match(template, /^Not run, and why:$/m, "the line that asks for what did not run");
});
