import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

// The selector behind `pnpm check:changed`: from the changed paths it picks the typechecks, the
// test files and the cheap gates a change needs, so a local run is not the full `pnpm check`
// (which CI runs on every pull request). The pieces are pure functions over an in-memory view of
// the repository (`createGraph`), so tests/check-changed.test.ts can drive them with a toy repo.

const codeFile = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const typeScriptLike = /\.(ts|tsx|mts|cts|json)$/;
const resolveExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
const jsToTs = { ".js": ".ts", ".jsx": ".tsx", ".mjs": ".mts", ".cjs": ".cts" };

/** `pnpm test` runs exactly these files (`node --import tsx --test tests/*.test.ts`). */
export const unitTest = /^tests\/[^/]+\.test\.ts$/;

/** Always part of a local run: the repository-rule lints, as in the CI `conventions` job. */
export const conventionsTest = "tests/repo-conventions.test.ts";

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
  { pattern: /^\.github\/actions\/setup\//, reason: "the CI setup of the test runner changed" },
];

// Paths whose change needs the contract compile and EIP-170 check (scripts/check-contracts.mjs).
const contractInputs = [
  /^contracts\//,
  /^deployments\//,
  /^packages\/adapters\/src\/protocol-abi/,
  /^scripts\/check-contracts\.mjs$/,
];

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
 * Comments are not literals, so prose that names a path does not count as reading it.
 */
function scan(path, text) {
  const kind = /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
  const imports = new Set();
  const literals = new Set();
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (node.text !== "") literals.add(node.text);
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
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      imports.add(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { imports, literals };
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
 * `@blink/client/templates/gm-lt-v1`) to the source file it exports.
 */
export function createGraph({ sources, others = [], workspace = {} }) {
  const exists = new Set([...Object.keys(sources), ...others]);
  const nodes = new Map();
  for (const [path, text] of Object.entries(sources)) {
    const edges = new Set();
    const { imports, literals } = scan(path, text);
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
    nodes.set(path, { edges, literals, normalized: null });
  }
  return { nodes, exists, workspace };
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
 * Whether `file` names the changed `path`: its full path, a literal that is the path or a
 * directory above it (`"docs"`, `"packages/adapters/migrations"`), or, for data and script
 * files that code reads or spawns by name, the file name or its directory name as a literal.
 */
function mentions(node, path) {
  for (const literal of node.literals) if (literal.includes(path)) return true;
  const name = posix.basename(path);
  const directory = posix.basename(posix.dirname(path));
  const isCode = typeScriptLike.test(path) && !path.startsWith("scripts/");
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

  for (const name of Object.keys(typechecks)) {
    const seeds = [...graph.nodes.keys()].filter((path) => typechecks[name].isRoot(path));
    const covered = reachable(graph, seeds);
    plan.typecheck[name] = paths.some(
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
        reasons.push(`imports ${path}${describeChain(chainTo(via, path))}`);
      }
    }
    for (const reachedFile of via.keys()) {
      for (const path of mentionsAny(reachedFile)) {
        const where = reachedFile === file ? "" : ` (in ${reachedFile})`;
        reasons.push(`names ${path}${where}`);
      }
    }
    if (file === conventionsTest) reasons.push("always runs, as the CI conventions job does");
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
  return plan.tests.some((entry) =>
    [...reachable(graph, [entry.file]).keys()].some((file) =>
      [...(graph.nodes.get(file)?.literals ?? [])].some((literal) => literal.includes("contracts/artifacts")),
    ),
  );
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
  return createGraph({ sources, others, workspace: workspaceExports(listed, root) });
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
