import ts from "typescript";

/** The tag of a browser test that runs in the desktop projects only (tests/browser/playwright.config.ts). */
export const OWN_SIZE_TAG = "@own-size";

export type BrowserTest = { line: number; title: string; tagged: boolean; ownSize: boolean };

// What could tell the two projects of one browser apart after the page has its size: the size or the project that is
// read, and another page, which opens at the project's size.
const tellsProjectsApart = new Set(["viewportSize", "project", "info", "testInfo", "context", "browser", "newPage", "newContext", "popup"]);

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
 * browser. The projects differ in the size a page opens at, and in nothing else.
 */
export function findBrowserTests(path: string, text: string): BrowserTest[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const tests: BrowserTest[] = [];
  let hooksOnlyStub = true;
  walk(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression.getText(file);
    const body = node.arguments.at(-1);
    if (body === undefined || !(ts.isArrowFunction(body) || ts.isFunctionExpression(body))) return;
    if (/^test\.(before|after)(Each|All)$/.test(callee)) {
      walk(body.body, (n) => {
        if (ts.isCallExpression(n) && !["stubApi", "marketsPageBody"].includes(n.expression.getText(file))) hooksOnlyStub = false;
      });
    }
    if (callee !== "test") return;
    const [fixtures, ...more] = body.parameters;
    const names = fixtures !== undefined && ts.isObjectBindingPattern(fixtures.name) ? fixtures.name.elements.map((e) => e.getText(file)) : [];
    const onlyPage = more.length === 0 && names.includes("page") && names.every((name) => name === "page" || name === "request");
    const said = words(body.body);
    tests.push({
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      title: node.arguments[0]!.getText(file),
      tagged: node.arguments.length > 2 && words(node.arguments[1]!).has(OWN_SIZE_TAG),
      ownSize: onlyPage && ts.isBlock(body.body) && setsItsSizeFirst(body.body) && ![...tellsProjectsApart].some((word) => said.has(word)),
    });
  });
  return hooksOnlyStub ? tests : tests.map((found) => ({ ...found, ownSize: false }));
}
