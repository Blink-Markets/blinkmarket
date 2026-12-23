import { readFileSync } from "node:fs";
import { posix } from "node:path";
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
  /** What the finding is about (a test's title, a variable), for an allowlist entry to name. */
  subject?: string;
}

const testModules = new Set(["node:test", "test", "@playwright/test"]);
const timerModules = new Set(["node:timers/promises", "timers/promises"]);
// What node:test and Playwright export that declares a test, a suite or a hook.
const testExports = new Set(["test", "it", "describe", "suite", "before", "after", "beforeEach", "afterEach"]);
// Names that mean a test function in a test file even when the import cannot be traced to those
// modules. Elsewhere they are ordinary words.
const conventionalTestNames = ["test", "it", "describe", "suite"];
const isTestFile = (path: string): boolean => path.startsWith("tests/") || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

/** Reads a repository file, or nothing: how a test function is followed through a local re-export. */
export type Read = (path: string) => string | undefined;

const readRepository: Read = (path) => {
  try {
    return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  } catch {
    return undefined;
  }
};

const members: Record<string, FocusKind> = {
  only: "only",
  runOnly: "only",
  skip: "skip",
  todo: "todo",
  fixme: "fixme",
  fail: "expected-failure",
};
const optionNames: Record<string, FocusKind> = { only: "only", skip: "skip", todo: "todo" };

/** The name a property is written under; undefined when only running the code would tell. */
function keyOf(key: ts.PropertyName | undefined): string | undefined {
  if (!key) return "";
  if (!ts.isComputedPropertyName(key)) return key.text;
  const expression = unwrap(key.expression);
  return ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression) ? expression.text : undefined;
}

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
    ts.isTypeAssertionExpression(node) ||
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

const assigning = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/**
 * Every value a name is given that a test function can travel by: `const a = b`, `a = b`, and the
 * elements of `[a] = [b]`.
 */
function aliasValues(file: ts.SourceFile): Map<string, ts.Expression[]> {
  const found = new Map<string, ts.Expression[]>();
  const add = (target: ts.Node, value: ts.Expression): void => {
    if (ts.isIdentifier(target)) found.set(target.text, [...(found.get(target.text) ?? []), value]);
    const source = unwrap(value);
    if (!(ts.isArrayBindingPattern(target) || ts.isArrayLiteralExpression(target)) || !ts.isArrayLiteralExpression(source)) return;
    target.elements.forEach((element, index) => {
      const item = source.elements[index];
      if (item && !ts.isOmittedExpression(element)) add(ts.isBindingElement(element) ? element.name : element, item);
    });
  };
  walk(file, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) add(node.name, node.initializer);
    if (ts.isBinaryExpression(node) && assigning.has(node.operatorToken.kind)) add(node.left, node.right);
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

// --- What a file imports ------------------------------------------------------------------------

interface Imports {
  /** Local names that are test functions, passed on from a test framework. */
  testNames: Set<string>;
  /** Namespace imports, by local name, with the members that are test functions. */
  namespaces: Map<string, ReadonlySet<string>>;
  /** Playwright's `mergeTests`, which builds a test function out of test functions. */
  builders: Set<string>;
  waitNames: Set<string>;
  timerNamespaces: Set<string>;
}

// Everything node:test offers on its namespace: the test functions and `only`, `skip`, `todo`.
const frameworkMembers: ReadonlySet<string> = new Set([...testExports, "only", "skip", "todo"]);

/** The file a relative specifier means, as TypeScript and Node would find it. */
function resolveModule(from: string, specifier: string, read: Read): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.join(posix.dirname(from), specifier);
  const typed = base.replace(/\.([mc]?)js$/, ".$1ts");
  const candidates = [base, typed, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`];
  return candidates.find((path) => read(path) !== undefined);
}

/** `require("m")` or `import("m")` -> `m`. */
function loadedModule(expression: ts.Expression): string | undefined {
  const node = unwrap(expression);
  if (!ts.isCallExpression(node)) return undefined;
  const loads = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
  const [specifier] = node.arguments;
  return loads && specifier && ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
}

function readImports(file: ts.SourceFile, path: string, read: Read, seen: Map<string, TestExports>): Imports {
  const found: Imports = {
    testNames: new Set(),
    namespaces: new Map(),
    builders: new Set(),
    waitNames: new Set(),
    timerNamespaces: new Set(),
  };
  const framework = (imported: string, local: string) => {
    if (testExports.has(imported)) found.testNames.add(local);
    // `import { skip } from "node:test"` is `test.skip` under another name.
    if (imported === "only" || imported === "skip" || imported === "todo") found.testNames.add(local);
    if (imported === "mergeTests") found.builders.add(local);
  };
  for (const statement of file.statements) {
    // `import nt = require("node:test")`.
    if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      const specifier = statement.moduleReference.expression;
      if (ts.isStringLiteral(specifier) && testModules.has(specifier.text)) {
        found.testNames.add(statement.name.text);
        found.namespaces.set(statement.name.text, frameworkMembers);
      }
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause) continue;
    const bindings = clause.namedBindings;
    if (testModules.has(module)) {
      if (clause.name) found.testNames.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) found.namespaces.set(bindings.name.text, frameworkMembers);
      else for (const element of bindings?.elements ?? []) framework((element.propertyName ?? element.name).text, element.name.text);
    } else if (timerModules.has(module)) {
      if (clause.name) found.timerNamespaces.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) found.timerNamespaces.add(bindings.name.text);
      else {
        for (const element of bindings?.elements ?? []) {
          const imported = (element.propertyName ?? element.name).text;
          if (imported === "setTimeout") found.waitNames.add(element.name.text);
          if (imported === "scheduler") found.timerNamespaces.add(element.name.text);
        }
      }
    } else {
      const target = resolveModule(path, module, read);
      if (target === undefined) continue;
      const exported = testExportsOf(target, read, seen);
      if (exported.size === 0) continue;
      if (clause.name && exported.has("default")) found.testNames.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) found.namespaces.set(bindings.name.text, new Set(exported.keys()));
      else {
        for (const element of bindings?.elements ?? []) {
          const imported = (element.propertyName ?? element.name).text;
          if (!exported.has(imported)) continue;
          const members = exported.get(imported);
          if (members) found.namespaces.set(element.name.text, members);
          else found.testNames.add(element.name.text);
        }
      }
    }
  }
  walk(file, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer) return;
    const module = loadedModule(node.initializer);
    if (module === undefined || !testModules.has(module)) return;
    if (ts.isIdentifier(node.name)) {
      found.testNames.add(node.name.text);
      found.namespaces.set(node.name.text, frameworkMembers);
    } else if (ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        const imported = element.propertyName ?? element.name;
        if (ts.isIdentifier(imported) && ts.isIdentifier(element.name)) framework(imported.text, element.name.text);
      }
    }
  });
  return found;
}

/** `only`, `skip` and `todo` imported by name from a test framework: local name to kind. */
function bareImports(file: ts.SourceFile): Map<string, FocusKind> {
  const found = new Map<string, FocusKind>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!testModules.has(statement.moduleSpecifier.text) || !bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported === "only" || imported === "skip" || imported === "todo") found.set(element.name.text, members[imported]!);
    }
  }
  return found;
}

/** Whether `expression` is a test function: an alias, a member, a choice of them or an extension. */
function isTestValue(expression: ts.Expression, names: ReadonlySet<string>, imports: Imports): boolean {
  const node = unwrap(expression);
  if (ts.isConditionalExpression(node)) return isTestValue(node.whenTrue, names, imports) || isTestValue(node.whenFalse, names, imports);
  if (ts.isCallExpression(node)) {
    const callee = chain(node.expression);
    if (!callee) return false;
    if (imports.builders.has(callee.root) && callee.names.length === 0) return true;
    return names.has(callee.root) && callee.names.at(-1) === "extend";
  }
  const reference = chain(node);
  if (!reference) return false;
  let rest = reference.names;
  if (rest[0] && imports.namespaces.get(reference.root)?.has(rest[0])) rest = rest.slice(1);
  else if (!names.has(reference.root)) return false;
  return rest.every((name) => name === "describe" || name in members);
}

/**
 * Adds to `names` every variable of the file that stands for one of them, and to the namespaces
 * every object that holds one in a property (`{ run: test }`).
 */
function followAliases(values: ReadonlyMap<string, ts.Expression[]>, names: Set<string>, imports: Imports): Set<string> {
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, initializers] of values) {
      if (!names.has(name) && initializers.some((value) => isTestValue(value, names, imports))) {
        names.add(name);
        grew = true;
      }
      for (const property of initializers.map(unwrap).filter(ts.isObjectLiteralExpression).flatMap((object) => [...object.properties])) {
        const held = ts.isShorthandPropertyAssignment(property) ? property.name : ts.isPropertyAssignment(property) ? property.initializer : undefined;
        const key = keyOf(property.name);
        const members = imports.namespaces.get(name);
        if (!held || !key || members?.has(key) || !isTestValue(held, names, imports)) continue;
        imports.namespaces.set(name, new Set([...(members ?? []), key]));
        grew = true;
      }
    }
  }
  return names;
}

/** A module's exports by name: a test function, or (`export * as ns`) a namespace with its members. */
type TestExports = Map<string, ReadonlySet<string> | undefined>;

/** The names `path` exports that are test functions: passed on from a framework, or built from one. */
function testExportsOf(path: string, read: Read, seen: Map<string, TestExports>): TestExports {
  const known = seen.get(path);
  if (known) return known;
  const exported: TestExports = new Map();
  seen.set(path, exported);
  const file = parse(path, read(path) ?? "");
  const imports = readImports(file, path, read, seen);
  const names = followAliases(aliasValues(file), new Set(imports.testNames), imports);
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement)) {
      if (!statement.isExportEquals && isTestValue(statement.expression, names, imports)) exported.set("default", undefined);
    } else if (ts.isVariableStatement(statement)) {
      if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && names.has(declaration.name.text)) exported.set(declaration.name.text, undefined);
      }
    } else if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      let source: TestExports = new Map([...names].map((name) => [name, undefined]));
      if (from !== undefined) {
        const target = resolveModule(path, from, read);
        source = testModules.has(from)
          ? new Map([...frameworkMembers].map((name) => [name, undefined]))
          : target === undefined ? new Map() : testExportsOf(target, read, seen);
      }
      const clause = statement.exportClause;
      if (!clause) {
        for (const [name, members] of source) if (name !== "default") exported.set(name, members);
      } else if (ts.isNamespaceExport(clause)) {
        if (source.size > 0) exported.set(clause.name.text, new Set(source.keys()));
      } else {
        for (const element of clause.elements) {
          const name = (element.propertyName ?? element.name).text;
          if (source.has(name)) exported.set(element.name.text, source.get(name));
        }
      }
    }
  }
  return exported;
}

// --- Focused and skipped tests ----------------------------------------------------------------

export function findFocusAndSkips(path: string, text: string, read: Read = readRepository): Finding<FocusKind>[] {
  const file = parse(path, text);
  const imports = readImports(file, path, read, new Map());
  const { namespaces } = imports;
  const values = declarations(file);
  const functions = functionDeclarations(file);
  // Aliases: `const d = describe`, `test.extend({...})`, `url ? describe : describe.skip`.
  const testNames = followAliases(
    aliasValues(file),
    new Set([...imports.testNames, ...(isTestFile(path) ? conventionalTestNames : [])]),
    imports,
  );
  /** Whether `root.names…` starts from a test function. */
  const startsAtTest = (root: string, names: readonly string[]): boolean =>
    testNames.has(root) || (!!names[0] && !!namespaces.get(root)?.has(names[0]));

  const findings: Finding<FocusKind>[] = [];
  const seen = new Set<string>();
  /** `title` is that of the test around `node`; a skip outside one is known by its reason. */
  const report = (node: ts.Node, kind: FocusKind, title: string | undefined) => {
    const key = `${node.pos}:${node.end}:${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    const found = finding(file, node, kind);
    findings.push({ ...found, subject: title ?? reasonOf(node) ?? found.text });
  };

  /** The last string handed to the call `node` is, or is the callee of. */
  const reasonOf = (node: ts.Node): string | undefined => {
    const call = ts.isCallExpression(node) ? node : ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
    return call?.arguments.map(unwrap).filter(ts.isStringLiteralLike).at(-1)?.text;
  };

  /** What a declaring call is called: its title, or the source of the expression that stands for it. */
  const titleOf = (call: ts.CallExpression): string | undefined => {
    const [first, ...rest] = call.arguments.map(unwrap);
    if (!first || ts.isFunctionLike(first)) return undefined;
    if (ts.isStringLiteralLike(first)) return first.text;
    const declares = rest.some((argument) => ts.isFunctionLike(argument) || ts.isObjectLiteralExpression(argument));
    return declares ? first.getText(file).replace(/\s+/g, " ") : undefined;
  };

  /** Whether `call` declares a test, suite or hook; `contexts` are the test-context names in scope. */
  const isTestCall = (call: ts.CallExpression, contexts: Set<string>): boolean => {
    const callee = chain(call.expression);
    if (!callee) return false;
    if (startsAtTest(callee.root, callee.names)) return true;
    return contexts.has(callee.root) && callee.names[0] === "test";
  };

  const checkBinding = (pattern: ts.ObjectBindingPattern, title: string | undefined) => {
    for (const element of pattern.elements) {
      const name = element.propertyName ?? element.name;
      if (ts.isIdentifier(name) && Object.hasOwn(members, name.text)) report(element, members[name.text]!, title);
    }
  };

  // Options objects, followed through `a ? b : c`, spreads and local constants. What cannot be
  // followed (an import, a parameter, a call) is reported: it could skip or focus the test.
  const checkOptions = (expression: ts.Expression, at: ts.Node, title: string | undefined, followed: Set<ts.Node>, fixtures: boolean): void => {
    const unreadable = () => {
      if (!fixtures) report(at, "opaque-options", title);
    };
    const node = unwrap(expression);
    if (followed.has(node)) return;
    followed.add(node);
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          checkOptions(property.expression, at, title, followed, fixtures);
          continue;
        }
        const name = keyOf(property.name);
        // A computed key that is no literal could be any of them.
        if (name === undefined) unreadable();
        if (name === undefined || !Object.hasOwn(optionNames, name)) continue;
        if (ts.isPropertyAssignment(property)) {
          const value = unwrap(property.initializer);
          if (value.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(value) && value.text === "undefined")) continue;
        }
        report(property, optionNames[name]!, title);
      }
    } else if (ts.isConditionalExpression(node)) {
      checkOptions(node.whenTrue, at, title, followed, fixtures);
      checkOptions(node.whenFalse, at, title, followed, fixtures);
    } else if (ts.isBinaryExpression(node)) {
      // `a || b` and `a ?? b` can be `a`; `a && b` is an object only when it is `b`.
      const either = node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
      if (either) checkOptions(node.left, at, title, followed, fixtures);
      checkOptions(node.right, at, title, followed, fixtures);
    } else if (ts.isIdentifier(node) && node.text !== "undefined") {
      const initializers = values.get(node.text);
      if (initializers) for (const value of initializers) checkOptions(value, at, title, followed, fixtures);
      else if (!functions.has(node.text)) unreadable();
    } else if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      unreadable();
    }
  };

  // The local names under which node:test's own `only`, `skip` and `todo` were imported.
  const bare = bareImports(file);
  // The same under another name: `const later = skip`.
  for (let grew = bare.size > 0; grew; ) {
    grew = false;
    for (const [name, initializers] of aliasValues(file)) {
      if (bare.has(name)) continue;
      for (const value of initializers.map(unwrap)) {
        const kind = ts.isIdentifier(value) ? bare.get(value.text) : undefined;
        if (kind) grew = Boolean(bare.set(name, kind));
      }
    }
  }

  // The bodies being read, so that one which registers itself is not entered again.
  const active = new Set<ts.Node>();
  const visit = (node: ts.Node, contexts: Set<string>, title?: string): void => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const reference = chain(node);
      const name = reference?.names.at(-1);
      if (reference && name && Object.hasOwn(members, name)) {
        if (startsAtTest(reference.root, reference.names) || contexts.has(reference.root)) report(node, members[name]!, title);
      }
    }
    // `skip("name", ...)`, imported from node:test under this or another name.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const imported = bare.get(node.expression.text);
      if (imported) report(node, imported, titleOf(node) ?? title);
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const source = chain(node.initializer);
      // Also `await import("node:test")` and `require("node:test")`, which no name stands for.
      const loaded = testModules.has(loadedModule(node.initializer) ?? "");
      if (loaded || (source && (testNames.has(source.root) || contexts.has(source.root)))) checkBinding(node.name, title);
    }
    if (ts.isCallExpression(node) && isTestCall(node, contexts)) {
      const own = titleOf(node) ?? title;
      // These take fixtures or settings, which cannot skip or focus a test, so need not be readable.
      // They take one argument. A call with more declares a test, such as `test.extend(f)("a", options, body)`.
      const fixtures = node.arguments.length === 1 && ["use", "extend", "configure"].includes(chain(node.expression)?.names.at(-1) ?? "");
      node.arguments.forEach((argument, index) => {
        const value = unwrap(argument);
        if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value) || ts.isFunctionLike(value)) return;
        // In `name, options, body`, whatever stands before the body is the options.
        const beforeBody = index < node.arguments.length - 1;
        if (ts.isObjectLiteralExpression(value) || (beforeBody && index > 0)) checkOptions(value, argument, own, new Set(), fixtures);
      });
      // The parameters of the body are test contexts (`t.skip()`, Playwright's `testInfo`).
      for (const argument of node.arguments) {
        const value = unwrap(argument);
        const body = ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : ts.isIdentifier(value) ? functions.get(value.text) : undefined;
        if (!body || active.has(body)) continue;
        const inner = new Set(contexts);
        for (const parameter of body.parameters) {
          if (ts.isIdentifier(parameter.name)) inner.add(parameter.name.text);
          else if (ts.isObjectBindingPattern(parameter.name)) checkBinding(parameter.name, own);
        }
        active.add(body);
        visit(body, inner, own);
        active.delete(body);
      }
      visit(node.expression, contexts, own);
      for (const argument of node.arguments) if (!ts.isFunctionLike(unwrap(argument))) visit(argument, contexts, own);
      return;
    }
    node.forEachChild((child) => visit(child, contexts, title));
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
  // Only the timer imports are read here: no re-export is followed.
  const { waitNames, timerNamespaces } = readImports(file, path, () => undefined, new Map());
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

/**
 * The findings of one kind that one file may have, and why: how many, or the subject of each, so
 * that one violation cannot be swapped for another.
 */
export type Allowed<Kind extends string = string> = readonly [path: string, kind: Kind, allowed: number | readonly string[], reason: string];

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
  const budget = new Map(allowed.map(([path, kind, limit]) => [`${path} ${kind}`, limit]));
  const counts = new Map<string, Finding<Kind>[]>();
  for (const [path, list] of findings) {
    for (const item of list) counts.set(`${path} ${item.kind}`, [...(counts.get(`${path} ${item.kind}`) ?? []), item]);
  }
  /** The names of `names` that no item of `list` uses up, and the items that no name covers. */
  const match = (list: readonly Finding<Kind>[], names: readonly string[]) => {
    const unused = [...names];
    const uncovered = list.filter((item) => {
      const at = unused.indexOf(item.subject ?? "");
      if (at < 0) return true;
      unused.splice(at, 1);
      return false;
    });
    return { unused, uncovered };
  };
  const where = (path: string, list: readonly Finding<Kind>[]) =>
    list.map((item) => `\n    ${path}:${item.line}: ${item.text}${item.subject === undefined ? "" : ` [${item.subject}]`}`).join("");
  for (const [key, list] of counts) {
    const limit = budget.get(key) ?? 0;
    const [path, kind] = key.split(" ") as [string, string];
    if (typeof limit === "number") {
      if (list.length > limit) unlisted.push(`${kind} in ${path}: ${list.length} found, ${limit} allowed${where(path, list)}`);
    } else {
      const { uncovered } = match(list, limit);
      if (uncovered.length > 0) unlisted.push(`${kind} in ${path}: not on the allowlist${where(path, uncovered)}`);
    }
  }
  for (const [path, kind, limit] of allowed) {
    const list = counts.get(`${path} ${kind}`) ?? [];
    if (typeof limit === "number") {
      if (list.length < limit) stale.push(`${path} ${kind}: the allowlist says ${limit}, the file has ${list.length}: lower or remove the entry`);
    } else {
      for (const name of match(list, limit).unused) {
        stale.push(`${path} ${kind}: the allowlist names \`${name}\`, which the file no longer has: remove it`);
      }
    }
  }
  return { unlisted, stale };
}
