import ts from "typescript";

// The analysers behind two rules of AGENTS.md, "Checks stay honest": no skipped or focused test,
// and no sleep or retry. They read the syntax tree, so a word in a string or a comment is not a
// hit and a renamed import is. tests/repo-conventions.test.ts holds the samples, the repository
// scan and the allowlists.

export type FocusKind = "only" | "skip" | "todo" | "fixme" | "expected-failure" | "opaque-options";
export type WaitKind = "fixed-wait" | "retry-loop" | "retries-setting";

export interface Finding<Kind extends string = string> {
  line: number;
  kind: Kind;
  text: string;
}

const testModules = new Set(["node:test", "test", "@playwright/test"]);
const timerModules = new Set(["node:timers/promises", "timers/promises"]);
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
  waitNames: Set<string>;
  timerNamespaces: Set<string>;
}

function readImports(file: ts.SourceFile): Imports {
  const found: Imports = {
    testNames: new Set(conventionalTestNames),
    namespaces: new Set(),
    waitNames: new Set(),
    timerNamespaces: new Set(),
  };
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const isTest = testModules.has(module);
    const isTimer = timerModules.has(module);
    if (!isTest && !isTimer) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) (isTest ? found.testNames : found.timerNamespaces).add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      (isTest ? found.namespaces : found.timerNamespaces).add(bindings.name.text);
    } else if (bindings) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        const local = element.name.text;
        if (isTest && testExports.has(imported)) found.testNames.add(local);
        if (isTimer && imported === "setTimeout") found.waitNames.add(local);
        if (isTimer && imported === "scheduler") found.timerNamespaces.add(local);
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

// --- Fixed waits and retries --------------------------------------------------------------------

type Loop = ts.ForStatement | ts.WhileStatement | ts.DoStatement | ts.ForOfStatement | ts.ForInStatement;

function isLoop(node: ts.Node): node is Loop {
  return ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);
}

function enclosingLoop(node: ts.Node): Loop | undefined {
  for (let at = node.parent; at && !ts.isFunctionLike(at); at = at.parent) if (isLoop(at)) return at;
  return undefined;
}

/** `i < 100` on the loop's own counter says nothing about the system under test. */
function isCounterOnly(loop: ts.ForStatement, condition: ts.Expression): boolean {
  if (!ts.isBinaryExpression(condition) || !ts.isIdentifier(condition.left)) return false;
  const operator = condition.operatorToken.kind;
  if (operator !== ts.SyntaxKind.LessThanToken && operator !== ts.SyntaxKind.LessThanEqualsToken) return false;
  const initializer = loop.initializer;
  return (
    !!initializer &&
    ts.isVariableDeclarationList(initializer) &&
    initializer.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === (condition.left as ts.Identifier).text)
  );
}

/** A loop that waits for something: its condition or an exit in its body observes a state. */
function observesAState(loop: Loop): boolean {
  if (ts.isWhileStatement(loop) || ts.isDoStatement(loop)) {
    if (loop.expression.kind !== ts.SyntaxKind.TrueKeyword) return true;
  } else if (ts.isForStatement(loop) && loop.condition) {
    if (loop.condition.kind !== ts.SyntaxKind.TrueKeyword && !isCounterOnly(loop, loop.condition)) return true;
  }
  let exits = false;
  walkSameFunction(loop.statement, (node) => {
    if (ts.isBreakStatement(node) || ts.isReturnStatement(node)) exits = true;
    if (ts.isThrowStatement(node)) {
      for (let at = node.parent; at && at !== loop; at = at.parent) if (ts.isIfStatement(at)) exits = true;
    }
  });
  return exits;
}

function contains(node: ts.Node, predicate: (inner: ts.Node) => boolean): boolean {
  let hit = false;
  walk(node, (inner) => {
    if (predicate(inner)) hit = true;
  });
  return hit;
}

/** `for (const x of xs)` whose attempt reads `x` tries each item once: that is not a retry. */
function triesEachItem(loop: Loop, attempt: ts.Block): boolean {
  if (!ts.isForOfStatement(loop) && !ts.isForInStatement(loop)) return false;
  if (!ts.isVariableDeclarationList(loop.initializer)) return false;
  const names = loop.initializer.declarations.map((declaration) => declaration.name.getText());
  return contains(attempt, (inner) => ts.isIdentifier(inner) && names.includes(inner.text));
}

/** The `try` statements in `loop` whose failure leads to another attempt. */
function retriedAttempts(loop: Loop, isWait: (node: ts.Node) => boolean): ts.TryStatement[] {
  const found: ts.TryStatement[] = [];
  walkSameFunction(loop.statement, (node) => {
    if (!ts.isTryStatement(node) || !node.catchClause || triesEachItem(loop, node.tryBlock)) return;
    const last = node.catchClause.block.statements.at(-1);
    const givesUp = !!last && (ts.isThrowStatement(last) || ts.isReturnStatement(last) || ts.isBreakStatement(last));
    const successLeaves = contains(node.tryBlock, (inner) => ts.isReturnStatement(inner) || ts.isBreakStatement(inner));
    // `catch` waits, or success leaves the loop and failure goes round again.
    if (contains(node.catchClause.block, isWait) || (successLeaves && !givesUp)) found.push(node);
  });
  return found;
}

export function findWaitsAndRetries(path: string, text: string): Finding<WaitKind>[] {
  const file = parse(path, text);
  const { waitNames, timerNamespaces } = readImports(file);
  const values = declarations(file);
  const functions = functionDeclarations(file);
  for (const [name, initializers] of values) {
    for (const value of initializers) {
      const call = unwrap(value);
      if (ts.isCallExpression(call) && chain(call.expression)?.names.concat(chain(call.expression)!.root).includes("promisify")) {
        if (call.arguments[0] && ts.isIdentifier(call.arguments[0]) && call.arguments[0].text === "setTimeout") waitNames.add(name);
      }
    }
  }

  /** `new Promise((r) => setTimeout(r, ms))`: nothing but the timer settles it. */
  const isTimerPromise = (node: ts.Node): boolean => {
    if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "Promise") return false;
    const executor = node.arguments?.[0];
    if (!executor || !(ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))) return false;
    const resolve = executor.parameters[0]?.name;
    if (!resolve || !ts.isIdentifier(resolve)) return false;
    let timedResolves = 0;
    let uses = 0;
    walk(executor.body, (inner) => {
      if (ts.isIdentifier(inner) && inner.text === resolve.text) uses += 1;
      if (!ts.isCallExpression(inner) || chain(inner.expression)?.names.concat(chain(inner.expression)!.root)[0] !== "setTimeout") return;
      const callback = inner.arguments[0];
      if (!callback) return;
      if (ts.isIdentifier(callback) && callback.text === resolve.text) timedResolves += 1;
      else if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
        walk(callback.body, (deep) => {
          if (ts.isCallExpression(deep) && ts.isIdentifier(deep.expression) && deep.expression.text === resolve.text) timedResolves += 1;
        });
      }
    });
    return timedResolves > 0 && uses === timedResolves;
  };

  const isWait = (node: ts.Node): boolean => {
    if (isTimerPromise(node)) return true;
    if (!ts.isCallExpression(node)) return false;
    const callee = chain(node.expression);
    if (!callee) return false;
    const last = callee.names.at(-1);
    if (last === undefined) return waitNames.has(callee.root);
    if (last === "waitForTimeout") return true;
    if (callee.root === "Atomics" && last === "wait") return true;
    return timerNamespaces.has(callee.root) && (last === "setTimeout" || last === "wait");
  };

  // Helpers that only wait (`const sleep = (ms) => new Promise(...)`, `() => sleep(25)`): the
  // call is the wait, the definition is not.
  const helperBodies = new Set<ts.Node>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, declaration] of functions) {
      if (waitNames.has(name) || !declaration.body) continue;
      let body: ts.Node = declaration.body;
      if (ts.isBlock(body)) {
        const only = body.statements.length === 1 ? body.statements[0]! : undefined;
        if (!only) continue;
        if (ts.isReturnStatement(only) && only.expression) body = only.expression;
        else if (ts.isExpressionStatement(only)) body = only.expression;
        else continue;
      }
      const value = unwrap(body as ts.Expression);
      if (!isWait(value)) continue;
      waitNames.add(name);
      helperBodies.add(value);
      grew = true;
    }
  }

  const findings: Finding<WaitKind>[] = [];
  const retried = new Set<ts.Node>();
  walk(file, (node) => {
    if (!isLoop(node)) return;
    const attempts = retriedAttempts(node, isWait);
    if (attempts.length === 0) return;
    retried.add(node);
    for (const attempt of attempts) findings.push(finding(file, attempt, "retry-loop"));
  });

  walk(file, (node) => {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      const off = ts.isPropertyAssignment(node) && (node.initializer.getText(file) === "0" || node.initializer.kind === ts.SyntaxKind.FalseKeyword);
      if (/^(retries|maxRetries|retryCount)$/.test(name) && !off) findings.push(finding(file, node, "retries-setting"));
    }
    if (!isWait(node) || helperBodies.has(node)) return;
    // Raced against something else, a timer is the bound that fails or ends the wait.
    const parent = node.parent;
    if (ts.isArrayLiteralExpression(parent) && ts.isCallExpression(parent.parent) && /^Promise\.(race|any)$/.test(parent.parent.expression.getText(file))) return;
    const loop = enclosingLoop(node);
    if (loop && (retried.has(loop) || observesAState(loop))) return;
    findings.push(finding(file, node, "fixed-wait"));
  });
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
