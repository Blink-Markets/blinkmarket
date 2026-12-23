import ts from "typescript";

// The analyser behind a rule of AGENTS.md, "Checks stay honest": no skipped or focused test.
// It reads the syntax tree, so a word in a string or a comment is not a
// hit and a renamed import is. tests/repo-conventions.test.ts holds the samples, the repository
// scan and the allowlist.

export type FocusKind = "only" | "skip" | "todo" | "fixme" | "expected-failure" | "opaque-options";

export interface Finding<Kind extends string = string> {
  line: number;
  kind: Kind;
  text: string;
}

const testModules = new Set(["node:test", "test", "@playwright/test"]);
// What node:test and Playwright export that declares a test, a suite or a hook.
const testExports = new Set(["test", "it", "describe", "suite", "before", "after", "beforeEach", "afterEach"]);
// Names that mean a test function even without an import from those modules: a Playwright suite
// often imports `test` from its own fixture file.
const conventionalTestNames = ["test", "it", "describe", "suite"];

const members: Record<string, FocusKind> = {
  only: "only",
  runOnly: "only",
  skip: "skip",
  todo: "todo",
  fixme: "fixme",
  fail: "expected-failure",
};
const optionNames: Record<string, FocusKind> = { only: "only", skip: "skip", todo: "todo" };

function parse(path: string, text: string): ts.SourceFile {
  const kind = /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : /\.[mc]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

function finding<Kind extends string>(file: ts.SourceFile, node: ts.Node, kind: Kind): Finding<Kind> {
  const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
  return { line: line + 1, kind, text: file.text.split("\n")[line]!.trim().slice(0, 100) };
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

/** Like `walk`, but does not enter functions declared inside `node`. */
function walkSameFunction(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => {
    if (!ts.isFunctionLike(child)) walkSameFunction(child, visit);
  });
}

function unwrap(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAwaitExpression(node)
  ) {
    return unwrap(node.expression);
  }
  return node;
}

/** `test.describe.only(x)` -> root `test`, names `describe`, `only`. */
function chain(expression: ts.Expression): { root: string; names: string[] } | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return { root: node.text, names: [] };
  if (ts.isCallExpression(node)) return chain(node.expression);
  let name: string | undefined;
  if (ts.isPropertyAccessExpression(node)) name = node.name.text;
  else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    name = node.argumentExpression.text;
  } else return undefined;
  const base = chain(node.expression);
  return base && { root: base.root, names: [...base.names, name] };
}

interface Imports {
  testNames: Set<string>;
  namespaces: Set<string>;
}

function readImports(file: ts.SourceFile): Imports {
  const found: Imports = { testNames: new Set(conventionalTestNames), namespaces: new Set() };
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!testModules.has(module) || !clause) continue;
    if (clause.name) found.testNames.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) found.namespaces.add(bindings.name.text);
    else if (bindings) {
      for (const element of bindings.elements) {
        if (testExports.has((element.propertyName ?? element.name).text)) found.testNames.add(element.name.text);
      }
    }
  }
  return found;
}

/** Every `const name = value`, by name; a name declared twice keeps both values. */
function declarations(file: ts.SourceFile): Map<string, ts.Expression[]> {
  const found = new Map<string, ts.Expression[]>();
  walk(file, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      found.set(node.name.text, [...(found.get(node.name.text) ?? []), node.initializer]);
    }
  });
  return found;
}

function functionDeclarations(file: ts.SourceFile): Map<string, ts.FunctionLikeDeclaration> {
  const found = new Map<string, ts.FunctionLikeDeclaration>();
  walk(file, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) found.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = unwrap(node.initializer);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) found.set(node.name.text, value);
    }
  });
  return found;
}

// --- Focused and skipped tests ----------------------------------------------------------------

export function findFocusAndSkips(path: string, text: string): Finding<FocusKind>[] {
  const file = parse(path, text);
  const { testNames, namespaces } = readImports(file);
  const values = declarations(file);
  const functions = functionDeclarations(file);

  // Aliases: `const d = describe`, `test.extend({...})`, `url ? describe : describe.skip`.
  const isTestValue = (expression: ts.Expression): boolean => {
    const node = unwrap(expression);
    if (ts.isConditionalExpression(node)) return isTestValue(node.whenTrue) || isTestValue(node.whenFalse);
    if (ts.isCallExpression(node)) {
      const callee = chain(node.expression);
      return !!callee && testNames.has(callee.root) && callee.names.at(-1) === "extend";
    }
    const reference = chain(node);
    return !!reference && testNames.has(reference.root) && reference.names.every((name) => name === "describe" || name in members);
  };
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, initializers] of values) {
      if (!testNames.has(name) && initializers.some(isTestValue)) {
        testNames.add(name);
        grew = true;
      }
    }
  }

  const findings: Finding<FocusKind>[] = [];
  const seen = new Set<string>();
  const report = (node: ts.Node, kind: FocusKind) => {
    const key = `${node.pos}:${node.end}:${kind}`;
    if (!seen.has(key)) findings.push(finding(file, node, kind));
    seen.add(key);
  };

  /** Whether `call` declares a test, suite or hook; `contexts` are the test-context names in scope. */
  const isTestCall = (call: ts.CallExpression, contexts: Set<string>): boolean => {
    const callee = chain(call.expression);
    if (!callee) return false;
    if (testNames.has(callee.root) || namespaces.has(callee.root)) return true;
    return contexts.has(callee.root) && callee.names[0] === "test";
  };

  const checkBinding = (pattern: ts.ObjectBindingPattern) => {
    for (const element of pattern.elements) {
      const name = element.propertyName ?? element.name;
      if (ts.isIdentifier(name) && Object.hasOwn(members, name.text)) report(element, members[name.text]!);
    }
  };

  // Options objects, followed through `a ? b : c`, spreads and local constants. What cannot be
  // followed (an import, a parameter, a call) is reported: it could skip or focus the test.
  const checkOptions = (expression: ts.Expression, at: ts.Node, followed: Set<ts.Node>): void => {
    const node = unwrap(expression);
    if (followed.has(node)) return;
    followed.add(node);
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          checkOptions(property.expression, at, followed);
          continue;
        }
        const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : "";
        if (!Object.hasOwn(optionNames, name)) continue;
        if (ts.isPropertyAssignment(property)) {
          const value = property.initializer;
          if (value.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(value) && value.text === "undefined")) continue;
        }
        report(property, optionNames[name]!);
      }
    } else if (ts.isConditionalExpression(node)) {
      checkOptions(node.whenTrue, at, followed);
      checkOptions(node.whenFalse, at, followed);
    } else if (ts.isBinaryExpression(node)) {
      checkOptions(node.right, at, followed);
    } else if (ts.isIdentifier(node) && node.text !== "undefined") {
      const initializers = values.get(node.text);
      if (initializers) for (const value of initializers) checkOptions(value, at, followed);
      else if (!functions.has(node.text)) report(at, "opaque-options");
    } else if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      report(at, "opaque-options");
    }
  };

  const visit = (node: ts.Node, contexts: Set<string>): void => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const reference = chain(node);
      const name = reference?.names.at(-1);
      if (reference && name && Object.hasOwn(members, name)) {
        const onTest = testNames.has(reference.root) || namespaces.has(reference.root);
        if (onTest || contexts.has(reference.root)) report(node, members[name]!);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const source = chain(node.initializer);
      if (source && (testNames.has(source.root) || contexts.has(source.root))) checkBinding(node.name);
    }
    if (ts.isCallExpression(node) && isTestCall(node, contexts)) {
      node.arguments.forEach((argument, index) => {
        const value = unwrap(argument);
        if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value) || ts.isFunctionLike(value)) return;
        // In `name, options, body`, whatever stands before the body is the options.
        const beforeBody = index < node.arguments.length - 1;
        if (ts.isObjectLiteralExpression(value) || (beforeBody && index > 0)) checkOptions(value, argument, new Set());
      });
      // The parameters of the body are test contexts (`t.skip()`, Playwright's `testInfo`).
      for (const argument of node.arguments) {
        const value = unwrap(argument);
        const body = ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : ts.isIdentifier(value) ? functions.get(value.text) : undefined;
        if (!body) continue;
        const inner = new Set(contexts);
        for (const parameter of body.parameters) {
          if (ts.isIdentifier(parameter.name)) inner.add(parameter.name.text);
          else if (ts.isObjectBindingPattern(parameter.name)) checkBinding(parameter.name);
        }
        visit(body, inner);
      }
      visit(node.expression, contexts);
      for (const argument of node.arguments) if (!ts.isFunctionLike(unwrap(argument))) visit(argument, contexts);
      return;
    }
    node.forEachChild((child) => visit(child, contexts));
  };
  visit(file, new Set());
  // A body named by identifier is visited once from its test call and once where it is declared;
  // `seen` keeps one finding for both.
  return findings.sort((a, b) => a.line - b.line);
}

// --- Allowlists that only shrink ----------------------------------------------------------------

/** `count` findings of one kind in one file, and why they are allowed. */
export type Allowed<Kind extends string = string> = readonly [path: string, kind: Kind, count: number, reason: string];

/**
 * What differs between the findings and the allowlist: findings above an entry's count (or with no
 * entry) and entries above what the file holds now.
 */
export function compareWithAllowlist<Kind extends string>(
  findings: ReadonlyMap<string, Finding<Kind>[]>,
  allowed: readonly Allowed<Kind>[],
): { unlisted: string[]; stale: string[] } {
  const unlisted: string[] = [];
  const stale: string[] = [];
  const budget = new Map(allowed.map(([path, kind, count]) => [`${path} ${kind}`, count]));
  const counts = new Map<string, Finding<Kind>[]>();
  for (const [path, list] of findings) {
    for (const item of list) counts.set(`${path} ${item.kind}`, [...(counts.get(`${path} ${item.kind}`) ?? []), item]);
  }
  for (const [key, list] of counts) {
    const limit = budget.get(key) ?? 0;
    if (list.length <= limit) continue;
    const [path, kind] = key.split(" ") as [string, string];
    const where = list.map((item) => `\n    ${path}:${item.line}: ${item.text}`).join("");
    unlisted.push(`${kind} in ${path}: ${list.length} found, ${limit} allowed${where}`);
  }
  for (const [path, kind, count] of allowed) {
    const found = counts.get(`${path} ${kind}`)?.length ?? 0;
    if (found < count) stale.push(`${path} ${kind}: the allowlist says ${count}, the file has ${found}: lower or remove the entry`);
  }
  return { unlisted, stale };
}
