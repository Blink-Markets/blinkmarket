import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

// The selector behind `pnpm check:changed`: from the changed paths it picks the typechecks, the
// test files and the cheap gates a change needs, so a local run is not the full `pnpm check`, and
// a pull request runs only the test files the change reaches. The pieces are pure functions over an in-memory view of
// the repository (`createGraph`), so tests/check-changed.test.ts can drive them with a toy repo.

const codeFile = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const typeScriptLike = /\.(ts|tsx|mts|cts|json)$/;
const resolveExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
const jsToTs = { ".js": ".ts", ".jsx": ".tsx", ".mjs": ".mts", ".cjs": ".cts" };

/** `pnpm test` runs exactly these files (`node --import tsx --test tests/*.test.ts`). */
export const unitTest = /^tests\/[^/]+\.test\.ts$/;

/** The repository-rule lints, which the CI `conventions` job runs on every pull request. */
export const conventionsTest = "tests/repo-conventions.test.ts";

/**
 * Test files that run because of what the graph cannot see: they list directories, walk the whole
 * tree or read files named only at run time. Each runs for every change that is not
 * documentation alone, or for the changes `when` matches. Add a file here, with its reason, when
 * a selection missed it for that cause.
 */
export const alwaysRunTests = [
  { file: conventionsTest, reason: "as the CI conventions job does" },
  { file: "tests/check-changed.test.ts", reason: "because it selects from the whole tree as it is" },
  { file: "tests/verify-plan.test.ts", reason: "because it routes every tracked file through the table" },
  { file: "tests/mechanism-model-isolation.test.ts", reason: "because it walks the tree for who imports the model" },
  { file: "tests/eslint.test.ts", reason: "because ESLint reads eslint.config.mjs by its name", when: /^eslint\.config\.mjs$/ },
  {
    file: "tests/deploy-preflight.test.ts",
    reason: "because it reads the source of every script the runbook names",
    when: /^scripts\/[^/]+\.ts$/,
  },
  {
    file: "tests/ci-workflow.test.ts",
    reason: "because it lists the browser tests through Playwright, to hold the parts of the browsers job to the whole suite",
    when: /^tests\/browser\//,
  },
];

/**
 * Changes that every test, typecheck and build depends on. Anything here runs the full
 * `pnpm check` instead of a selection. The test runner is the `test` script in package.json and
 * the setup action of CI, so both are listed.
 */
export const fullSuiteTriggers = [
  { pattern: /(^|\/)package\.json$/, reason: "a package manifest changed" },
  { pattern: /^pnpm-(lock|workspace)\.yaml$/, reason: "the lockfile or the workspace changed" },
  { pattern: /^tsconfig[^/]*\.json$/, reason: "the root TypeScript configuration changed" },
  { pattern: /^\.(nvmrc|npmrc)$/, reason: "the runtime pin or the registry configuration changed" },
  { pattern: /^\.gitattributes$/, reason: "the line endings of every checkout changed" },
  { pattern: /^\.github\/(workflows|actions)\//, reason: "the CI workflow or the setup of the test runner changed" },
  { pattern: /^scripts\/(ci-plan|verify-plan|check-changed)[^/]*$/, reason: "the plan or the test selection changed" },
];

// Paths whose change needs the contract compile and EIP-170 check (scripts/check-contracts.mjs).
const contractInputs = [
  /^contracts\//,
  /^deployments\//,
  /^packages\/adapters\/src\/protocol-abi/,
  /^scripts\/check-contracts\.mjs$/,
];

// What scripts/check-contracts.mjs compiles into contracts/artifacts. The artifacts are ignored by
// git, so no import or literal leads from a test that reads them back to these sources.
const artifactInputs = [/^contracts\/src\//, /^scripts\/check-contracts\.mjs$/];

// What each typecheck compiles. A path changes a typecheck when it is one of these roots or a
// file that one of them imports, directly or through other files.
const typechecks = {
  root: {
    // tsconfig.json: include minus exclude.
    isRoot: (path) =>
      typeScriptLike.test(path) &&
      (/^(apps\/[^/]+|packages\/[^/]+)\/src\//.test(path) ||
        /^(tests|scripts|examples)\//.test(path)) &&
      !path.startsWith("apps/web/"),
  },
  web: { isRoot: (path) => path.startsWith("apps/web/") && typeScriptLike.test(path) },
  video: { isRoot: (path) => path.startsWith("video/") && typeScriptLike.test(path) },
};

// Calls that start another program; the script files named in their arguments are run by the test.
const spawnCalls = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "fork", "exec", "execSync"]);

// Literals that name a directory without saying which; matching them would select everything.
const genericNames = new Set(["src", "tests", "test", "dist", "lib", "app", "node_modules"]);

function normalizeLiteral(text) {
  let value = text.replace(/\\/g, "/");
  while (value.startsWith("./") || value.startsWith("../")) {
    value = value.slice(value.indexOf("/") + 1);
  }
  return value.replace(/\/+$/, "");
}

/**
 * One pass over a source file: the specifiers it imports (import/export-from, `import("x")`,
 * `require("x")`, `import x = require("x")`, `import("x").T`) and the string literals it holds.
 * Comments are not literals, so prose that names a path does not count as reading it. `spawned`
 * holds the literals that a spawn-family call receives, directly or through a variable it passes.
 * `computed` says that some `import()` or `require()` takes a specifier that is not a literal.
 */
function scan(path, text) {
  const kind = /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
  const imports = new Set();
  const literals = new Set();
  const spawned = new Set(); // literals in the arguments of a spawn call
  const spawnedNames = new Set(); // identifiers in those arguments
  const declared = new Map(); // variable name -> literals of its initializer
  let computed = false;
  const literalsIn = (root) => {
    const found = [];
    const walk = (node) => {
      if (isLiteralPart(node) && node.text !== "") found.push(node.text);
      ts.forEachChild(node, walk);
    };
    walk(root);
    return found;
  };
  const visit = (node) => {
    if (isLiteralPart(node) && node.text !== "") literals.add(node.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      declared.set(node.name.text, [...(declared.get(node.name.text) ?? []), ...literalsIn(node.initializer)]);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (spawnCalls.has(name)) {
        for (const argument of node.arguments) {
          for (const text of literalsIn(argument)) spawned.add(text);
          const collect = (inner) => {
            if (ts.isIdentifier(inner)) spawnedNames.add(inner.text);
            ts.forEachChild(inner, collect);
          };
          collect(argument);
        }
      }
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.add(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      imports.add(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const target = node.expression;
      const argument = node.arguments[0];
      const isLoader =
        target.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(target) && target.text === "require");
      if (isLoader && argument !== undefined && ts.isStringLiteralLike(argument)) imports.add(argument.text);
      else if (isLoader) computed = true;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      imports.add(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const name of spawnedNames) for (const text of declared.get(name) ?? []) spawned.add(text);
  return { imports, literals, spawned, computed };
}

function isLiteralPart(node) {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)
  );
}

function candidatesFor(base) {
  const extension = posix.extname(base);
  const list = [base];
  const swapped = jsToTs[extension];
  if (swapped !== undefined) list.push(base.slice(0, -extension.length) + swapped);
  for (const added of resolveExtensions) list.push(base + added);
  for (const added of resolveExtensions) list.push(`${base}/index${added}`);
  return list;
}

/**
 * The import graph of the repository's code. `sources` maps each code file to its text and
 * `others` lists the remaining tracked files (JSON, SQL, Markdown, ...) so imports and mentions
 * of them resolve. `workspace` maps a workspace specifier (`@blink/domain`,
 * `@blink/client/templates/gm-lt-v1`) to the source file it exports. `packageScripts` maps a
 * root package.json script name to its command, for tests that run `pnpm <script>`.
 *
 * A file that spawns a script gets an edge to it, so what the script imports counts as what the
 * file reaches: the child process runs that code. Only code files named in the arguments of a
 * spawn-family call count, not a script a test merely reads.
 */
export function createGraph({ sources, others = [], workspace = {}, packageScripts = {} }) {
  const exists = new Set([...Object.keys(sources), ...others]);
  const nodes = new Map();
  for (const [path, text] of Object.entries(sources)) {
    const edges = new Set();
    const { imports, literals, spawned, computed } = scan(path, text);
    for (const specifier of imports) {
      if (specifier.startsWith(".")) {
        const base = posix.normalize(posix.join(posix.dirname(path), specifier));
        const found = candidatesFor(base).find((candidate) => exists.has(candidate));
        if (found !== undefined) {
          edges.add(found);
        } else {
          // The target is missing (deleted or renamed): keep the names it could have had, so
          // deleting a file still selects the files that imported it.
          for (const candidate of candidatesFor(base).slice(0, 2)) edges.add(candidate);
        }
      } else if (workspace[specifier] !== undefined) {
        edges.add(workspace[specifier]);
      }
    }
    // A computed specifier is built from names the file holds, so the modules it names in full
    // count as imported.
    for (const literal of computed ? literals : []) {
      const bases = [posix.normalize(literal), posix.join(posix.dirname(path), literal)];
      const found = bases.flatMap(candidatesFor).find((candidate) => Object.hasOwn(sources, candidate));
      if (found !== undefined && found !== path) edges.add(found);
    }
    const spawns = spawnedScripts(path, spawned, packageScripts, sources);
    for (const target of spawns) edges.add(target);
    nodes.set(path, { edges, spawns, literals, normalized: null, prefixes: null });
  }
  return { nodes, exists, workspace };
}

// A code file path inside a command line or an inline script: it may sit in quotes, parentheses
// or before a semicolon (`-e "import './scripts/tool.ts';"`), so these characters end it.
const codePath = /[^\s'"`()<>;,=]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)(?![A-Za-z0-9_])/g;

/** The code files that a spawn call in `path` runs: named by a literal, or by a `pnpm <script>`. */
function spawnedScripts(path, spawned, packageScripts, sources) {
  const targets = new Set();
  const tokens = [];
  const names = new Set();
  for (const literal of spawned) {
    for (const token of literal.split(/\s+/)) if (token !== "") names.add(token);
    tokens.push(...(literal.match(codePath) ?? []));
  }
  if (names.has("pnpm")) {
    for (const name of names) tokens.push(...((packageScripts[name] ?? "").match(codePath) ?? []));
  }
  for (const token of tokens) {
    // `./x` is read from the test's directory first (`new URL("./x", import.meta.url)`), then from
    // the repository root, where an inline `-e` script or a command string runs.
    const bases = token.startsWith(".")
      ? [posix.join(posix.dirname(path), token), posix.normalize(token)]
      : [posix.normalize(token), posix.join(posix.dirname(path), token)];
    for (const base of bases) {
      const found = candidatesFor(base).find((candidate) => Object.hasOwn(sources, candidate));
      if (found !== undefined && found !== path) {
        targets.add(found);
        break;
      }
    }
  }
  return targets;
}

function normalizedLiterals(node) {
  if (node.normalized === null) {
    node.normalized = new Set();
    for (const raw of node.literals) {
      const value = normalizeLiteral(raw);
      if (value.length >= 3 && !/\s/.test(value)) node.normalized.add(value);
    }
  }
  return node.normalized;
}

/**
 * Literals that start a path built at run time (`"infra/Dockerfile." + service`): path-like,
 * ending in a name part (not a directory boundary, which `normalizedLiterals` covers) and long
 * enough that they do not match unrelated paths by chance.
 */
function pathFronts(node) {
  if (node.prefixes === null) {
    node.prefixes = new Set();
    for (const raw of node.literals) {
      const value = raw.replace(/\\/g, "/").replace(/^(\.{1,2}\/|\/)+/, "");
      const name = value.slice(value.lastIndexOf("/") + 1);
      if (value.includes("/") && !/\s/.test(value) && value.length >= 8 && name.length >= 4) {
        node.prefixes.add(value);
      }
    }
  }
  return node.prefixes;
}

/** Everything reachable from `seeds` over import edges, each with the path that reached it. */
export function reachable(graph, seeds) {
  const via = new Map();
  const queue = [];
  for (const seed of seeds) {
    if (!via.has(seed)) {
      via.set(seed, null);
      queue.push(seed);
    }
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    for (const next of graph.nodes.get(current)?.edges ?? []) {
      if (!via.has(next)) {
        via.set(next, current);
        queue.push(next);
      }
    }
  }
  return via;
}

function chainTo(via, target) {
  const chain = [];
  for (let at = target; at !== null && at !== undefined; at = via.get(at)) chain.unshift(at);
  return chain;
}

/**
 * Whether `file` names the changed `path`: its full path, a literal that is the path, the front
 * of it (`"infra/Dockerfile."` of `infra/Dockerfile.api`) or a directory above it (`"docs"`,
 * `"packages/adapters/migrations"`), or, for data and script
 * files that code reads or spawns by name, the file name or its directory name as a literal.
 */
function mentions(node, path) {
  for (const literal of node.literals) if (literal.includes(path)) return true;
  for (const front of pathFronts(node)) if (path.startsWith(front)) return true;
  const name = posix.basename(path);
  const directory = posix.basename(posix.dirname(path));
  const isCode = typeScriptLike.test(path) && !path.endsWith(".json") && !path.startsWith("scripts/");
  for (const literal of normalizedLiterals(node)) {
    if (genericNames.has(literal)) continue;
    if (path === literal || path.startsWith(`${literal}/`)) return true;
    if (!isCode && !path.endsWith("package.json")) {
      if (literal.endsWith(`/${name}`) || literal === name) return true;
      if (literal === directory) return true;
    }
  }
  return false;
}

/** Test files of `graph`, as `pnpm test` would pick them. */
export function unitTestFiles(graph) {
  return [...graph.nodes.keys()].filter((path) => unitTest.test(path)).sort();
}

/**
 * What to run for the changed `paths`.
 * Returns `{ full, typecheck: {root, web, video}, contracts, tests: [{file, reasons}], docsOnly }`.
 * `full` is a reason string when the whole `pnpm check` must run, else null.
 */
export function planCheck(paths, graph, docsOnlyPattern) {
  const trigger = paths
    .map((path) => fullSuiteTriggers.find((entry) => entry.pattern.test(path)))
    .find((entry) => entry !== undefined);
  const plan = {
    full: trigger === undefined ? null : trigger.reason,
    typecheck: { root: false, web: false, video: false },
    contracts: paths.some((path) => contractInputs.some((pattern) => pattern.test(path))),
    tests: [],
    docsOnly: paths.length > 0 && paths.every((path) => docsOnlyPattern.test(path)),
  };
  if (plan.full !== null) return plan;

  // The compiler reads a `.mjs` file through the `.d.mts` shim next to it, so an edit to the
  // script is an edit to the shim as far as the typechecks go.
  const typed = paths.map((path) => {
    const shim = path.endsWith(".mjs") ? `${path.slice(0, -4)}.d.mts` : null;
    return shim !== null && graph.exists.has(shim) ? shim : path;
  });
  for (const name of Object.keys(typechecks)) {
    const seeds = [...graph.nodes.keys()].filter((path) => typechecks[name].isRoot(path));
    const covered = reachable(graph, seeds);
    plan.typecheck[name] = typed.some(
      (path) => typeScriptLike.test(path) && (typechecks[name].isRoot(path) || covered.has(path)),
    );
  }

  const mentioned = new Map();
  const mentionsAny = (file) => {
    if (!mentioned.has(file)) {
      const node = graph.nodes.get(file);
      mentioned.set(
        file,
        node === undefined ? [] : paths.filter((path) => path !== file && mentions(node, path)),
      );
    }
    return mentioned.get(file);
  };
  for (const file of unitTestFiles(graph)) {
    const reasons = [];
    if (paths.includes(file)) reasons.push("the test file changed");
    const via = reachable(graph, [file]);
    for (const path of paths) {
      if (path !== file && via.has(path)) {
        const chain = chainTo(via, path);
        const spawns = chain.slice(0, -1).some((from, index) => graph.nodes.get(from)?.spawns.has(chain[index + 1]));
        reasons.push(
          spawns
            ? `reaches ${path} through a spawned script${describeChain(chain)}`
            : `imports ${path}${describeChain(chain)}`,
        );
      }
    }
    const compiled = paths.find((path) => artifactInputs.some((pattern) => pattern.test(path)));
    if (compiled !== undefined && readsArtifacts(graph, via)) {
      reasons.push(`reads contracts/artifacts, compiled from ${compiled}`);
    }
    for (const reachedFile of via.keys()) {
      for (const path of mentionsAny(reachedFile)) {
        const where = reachedFile === file ? "" : ` (in ${reachedFile})`;
        reasons.push(`names ${path}${where}`);
      }
    }
    const unseen = alwaysRunTests.find((entry) => entry.file === file);
    const due =
      unseen !== undefined &&
      (file === conventionsTest || (!plan.docsOnly && (unseen.when === undefined || paths.some((path) => unseen.when.test(path)))));
    if (due) reasons.push(`always runs, ${unseen.reason}`);
    if (reasons.length > 0) plan.tests.push({ file, reasons: [...new Set(reasons)] });
  }
  return plan;
}

function describeChain(chain) {
  return chain.length <= 2 ? "" : ` (via ${chain.slice(1, -1).join(" -> ")})`;
}

/**
 * Whether a selected test needs the compiled contract artifacts (`contracts/artifacts`), which
 * only `scripts/check-contracts.mjs` writes.
 */
export function needsArtifacts(plan, graph) {
  return plan.tests.some((entry) => readsArtifacts(graph, reachable(graph, [entry.file])));
}

function readsArtifacts(graph, via) {
  return [...via.keys()].some((file) =>
    [...(graph.nodes.get(file)?.literals ?? [])].some((literal) => literal.includes("contracts/artifacts")),
  );
}

/**
 * How the checks of a plan are run, to keep the peak memory near the sequential `pnpm check`:
 * `check:contracts` first (it also prepares the artifacts that selected tests read), then the
 * typechecks one after another next to the test run.
 */
export function executionOrder(plan, graph) {
  return {
    contractsFirst: plan.contracts || needsArtifacts(plan, graph),
    typechecks: Object.keys(typechecks).filter((name) => plan.typecheck[name]),
  };
}

/** The `node --test` file concurrency: half the cores, at least 2 and at most 4. */
export function testConcurrency(cpus) {
  return Math.min(4, Math.max(2, Math.floor(cpus / 2)));
}

/** Reads the repository at `root`: tracked and untracked files, minus the ignored ones. */
export function loadRepo(root = ".") {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path !== "");
  const sources = {};
  const others = [];
  for (const path of listed) {
    let text;
    try {
      text = readFileSync(posix.join(root, path), "utf8");
    } catch {
      continue; // deleted from the working tree but still listed
    }
    if (codeFile.test(path)) sources[path] = text;
    else others.push(path);
  }
  return createGraph({
    sources,
    others,
    workspace: workspaceExports(listed, root),
    packageScripts: rootScripts(root),
  });
}

function rootScripts(root) {
  try {
    const manifest = JSON.parse(readFileSync(posix.join(root, "package.json"), "utf8"));
    return manifest.scripts !== null && typeof manifest.scripts === "object" ? manifest.scripts : {};
  } catch {
    return {};
  }
}

function workspaceExports(listed, root) {
  const map = {};
  for (const path of listed.filter((entry) => /^(apps|packages|examples)\/[^/]+\/package\.json$|^video\/package\.json$/.test(entry))) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(posix.join(root, path), "utf8"));
    } catch {
      continue;
    }
    if (typeof manifest.name !== "string") continue;
    const directory = posix.dirname(path);
    const exported = manifest.exports ?? manifest.main;
    const entries =
      typeof exported === "string"
        ? { ".": exported }
        : exported !== null && typeof exported === "object"
          ? exported
          : {};
    for (const [subpath, target] of Object.entries(entries)) {
      if (typeof target !== "string") continue;
      const specifier = subpath === "." ? manifest.name : manifest.name + subpath.slice(1);
      map[specifier] = posix.normalize(posix.join(directory, target));
    }
  }
  return map;
}
