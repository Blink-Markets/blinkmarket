import ts from "typescript";

export type BrowserTest = { line: number; title: string; ownSize: boolean };

// What could tell the two projects of one browser apart after the page has its size: the size or the project that is
// read, and another page, which opens at the project's size.
const tellsProjectsApart = ["viewportSize", "project", "info", "testInfo", "context", "browser", "newPage", "newContext", "popup"];

const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};
const words = (node: ts.Node): Set<string> => {
  const found = new Set<string>();
  walk(node, (n) => {
    if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) found.add(n.text);
  });
  return found;
};

/** What each function and constant declared at the top of these files says, by its name. */
function declaredWords(files: readonly ts.SourceFile[]): Map<string, Set<string>> {
  const declared = new Map<string, Set<string>>();
  const add = (name: string, node: ts.Node) => declared.set(name, new Set([...(declared.get(name) ?? []), ...words(node)]));
  for (const statement of files.flatMap((file) => [...file.statements])) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) add(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer !== undefined) add(name.text, initializer);
      }
    }
  }
  return declared;
}

/** The words of `body` and of everything declared that it names, and that those name in turn. */
function reachableWords(body: ts.Node, declared: Map<string, Set<string>>): Set<string> {
  const reached = words(body);
  // A set visits what is added while it is walked.
  for (const word of reached) for (const next of declared.get(word) ?? []) reached.add(next);
  return reached;
}

/** Whether every run of `body` sets the page's size, to a value of its own, before it does anything else with the page. */
function setsItsSizeFirst(body: ts.Block): boolean {
  let first: ts.Identifier | undefined;
  walk(body, (n) => {
    if (first === undefined && ts.isIdentifier(n) && n.text === "page") first = n;
  });
  const member = first?.parent;
  if (member === undefined || !ts.isPropertyAccessExpression(member) || member.name.text !== "setViewportSize") return false;
  const call = member.parent;
  if (!ts.isCallExpression(call) || call.expression !== member || !ts.isAwaitExpression(call.parent)) return false;
  if (call.arguments.some((argument) => words(argument).has("page"))) return false;
  // A statement of the body, or of a loop over a list written there: not behind a condition or in a function.
  let at: ts.Node = call.parent.parent;
  if (!ts.isExpressionStatement(at)) return false;
  while (at.parent !== body) {
    at = at.parent;
    const loop = ts.isForOfStatement(at) && ts.isArrayLiteralExpression(at.expression) && at.expression.elements.length > 0;
    if (!loop && !(ts.isBlock(at) && ts.isForOfStatement(at.parent))) return false;
  }
  return true;
}

/**
 * The tests of a browser spec, and for each whether its run is the same in the desktop and the mobile project of a
 * browser. The projects differ in the size a page opens at, and in nothing else. `helpers` are the texts of the
 * modules the specs share, so that what a helper does with the page counts too.
 */
export function findBrowserTests(path: string, text: string, helpers: readonly string[] = []): BrowserTest[] {
  const parse = (name: string, source: string) => ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const file = parse(path, text);
  const declared = declaredWords([file, ...helpers.map((source, index) => parse(`helper-${index}.ts`, source))]);
  const tests: BrowserTest[] = [];
  let hooksOnlyStub = true;
  walk(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression.getText(file);
    const body = node.arguments.at(-1);
    const inline = body !== undefined && (ts.isArrowFunction(body) || ts.isFunctionExpression(body));
    if (/^test\.(before|after)(Each|All)$/.test(callee)) {
      // A hook given by name, or made by a call, is not read: it may open a page.
      if (!inline) hooksOnlyStub = false;
      else
        walk(body.body, (n) => {
          if (ts.isCallExpression(n) && !["stubApi", "marketsPageBody"].includes(n.expression.getText(file))) hooksOnlyStub = false;
        });
    }
    if (!inline) return;
    if (callee !== "test") return;
    const [fixtures, ...more] = body.parameters;
    const names = fixtures !== undefined && ts.isObjectBindingPattern(fixtures.name) ? fixtures.name.elements.map((e) => e.getText(file)) : [];
    const onlyPage = more.length === 0 && names.includes("page") && names.every((name) => name === "page" || name === "request");
    const said = reachableWords(body.body, declared);
    tests.push({
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      title: node.arguments[0]!.getText(file),
      ownSize: onlyPage && ts.isBlock(body.body) && setsItsSizeFirst(body.body) && !tellsProjectsApart.some((word) => said.has(word)),
    });
  });
  return hooksOnlyStub ? tests : tests.map((found) => ({ ...found, ownSize: false }));
}

/**
 * From the output of `playwright test --list`: each test by its place and full title, with the projects that run it. It
 * reads what Playwright decided, so it does not matter how a test was left out of one. A test written in a loop is one
 * entry for each of its titles.
 */
export function projectsOf(list: string): Map<string, { place: string; projects: string[] }> {
  const tests = new Map<string, { place: string; projects: string[] }>();
  for (const [, project, name, place] of list.matchAll(/^\s*\[([^\]]+)\] › ((\S+?:\d+):\d+ › .*)$/gm)) {
    const known = tests.get(name!) ?? { place: place!, projects: [] };
    known.projects.push(project!);
    tests.set(name!, known);
  }
  return tests;
}
