// The repository's own ESLint rules for tests/ (eslint.config.mjs). Each one refuses a way a test
// can pass without having checked anything, or can disturb the tests that run after it.
import { dirname, relative, resolve, sep } from "node:path";

/** Whether anything under `node` satisfies `found`. */
function contains(context, node, found) {
  if (found(node)) return true;
  for (const key of context.sourceCode.visitorKeys[node.type] ?? []) {
    for (const child of [node[key]].flat()) {
      if (child && typeof child.type === "string" && contains(context, child, found)) return true;
    }
  }
  return false;
}

const isFunction = (node) => node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

// --- A swallowed error --------------------------------------------------------------------------

/** `throw`, or a call that fails the test. */
const fails = (context) => (node) =>
  node.type === "ThrowStatement" ||
  (node.type === "CallExpression" && /^assert\.fail$/.test(context.sourceCode.getText(node.callee)));

const unused = (context, declaring) => context.sourceCode.getDeclaredVariables(declaring).every((v) => v.references.length === 0);

/** Whether the value of `node` is thrown away, awaited or not. */
const isDiscarded = ({ parent }) =>
  parent.type === "ExpressionStatement" ||
  ((parent.type === "AwaitExpression" || (parent.type === "UnaryExpression" && parent.operator === "void")) && isDiscarded(parent));

const noSwallowedError = {
  meta: {
    type: "problem",
    schema: [],
    messages: { swallowed: "This catch neither uses nor rethrows what it caught, so any error passes here." },
  },
  create(context) {
    const drops = (handler) =>
      isFunction(handler) &&
      (handler.params.length === 0 || unused(context, handler)) &&
      !contains(context, handler.body, fails(context));
    const report = (node) => context.report({ node, messageId: "swallowed" });
    return {
      CatchClause(node) {
        if (node.param && !unused(context, node)) return;
        if (!contains(context, node.body, fails(context))) report(node);
      },
      "CallExpression[callee.property.name='catch']"({ arguments: [handler] }) {
        if (drops(handler)) report(handler);
      },
      // The same in `then(onValue, onError)`, when onError does nothing and nobody reads the answer.
      "CallExpression[callee.property.name='then']"(node) {
        const [, handler] = node.arguments;
        if (isDiscarded(node) && drops(handler) && doesNothing(context, handler.body)) report(handler);
      },
    };
  },
};

// --- A write to process.env ---------------------------------------------------------------------

const wrappers = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);
const unwrapped = (node) => (wrappers.has(node?.type) ? unwrapped(node.expression) : node);
const propertyName = (node) => (node.computed ? node.property.value : node.property.name);
const processModules = new Set(["node:process", "process"]);

/** The variable an identifier refers to, when this file declares or imports it. */
function variableOf(context, node) {
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
  }
  return undefined;
}

// A name stands for `process` or `process.env` where every value it has been given is that one. It
// may be written in its declaration or later. When the use and every write are in one function, the
// writes placed before the use are asked, so that a copy assigned afterwards excuses nothing;
// otherwise, and when none comes first, all of them are. That goes by position in the text, not by
// the order of execution.

/** What a write reference gives its name: the value, and the property a destructuring takes of it. */
function givenBy({ identifier, writeExpr }) {
  const parent = identifier.parent;
  const assigns = (node, target) =>
    (node.type === "VariableDeclarator" && node.id === target && node.init === writeExpr) ||
    (node.type === "AssignmentExpression" && node.operator === "=" && node.left === target);
  if (assigns(parent, identifier)) return { value: writeExpr };
  if (parent.type !== "Property" || parent.computed || parent.parent.type !== "ObjectPattern") return undefined;
  if (!assigns(parent.parent.parent, parent.parent)) return undefined;
  return { value: writeExpr, property: parent.key.name ?? parent.key.value };
}

/** The writes to `variable` that say what it holds at `use`, one of its references. */
function writesAt(variable, use) {
  const every = variable.references.filter((reference) => reference.isWrite());
  const scope = variable.references.find(({ identifier }) => identifier === use)?.from.variableScope;
  if (!scope || every.some(({ from }) => from.variableScope !== scope)) return every;
  // In `e = Object.assign(e, ...)` the value is read before the write happens.
  const before = every.filter(({ identifier, writeExpr }) => (writeExpr ?? identifier).range[1] <= use.range[0]);
  return before.length > 0 ? before : every;
}

/** Whether `variable` is written at all, and every value it has been given by `use` passes `is`. */
function alwaysGiven(variable, use, followed, is) {
  if (followed.has(variable)) return false;
  followed.add(variable);
  const writes = writesAt(variable, use);
  const all = writes.length > 0 && writes.every((reference) => {
    const given = givenBy(reference);
    return given !== undefined && is(given);
  });
  followed.delete(variable);
  return all;
}

/** `process`, however it was reached. */
function isProcess(context, expression, followed = new Set()) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") return node.object.name === "globalThis" && propertyName(node) === "process";
  if (node?.type !== "Identifier") return false;
  if (node.name === "process") return true;
  const variable = variableOf(context, node);
  const [def] = variable?.defs ?? [];
  if (def?.type === "ImportBinding") return processModules.has(def.parent.source.value) && def.node.type !== "ImportSpecifier";
  if (def?.type !== "Variable") return false;
  return alwaysGiven(variable, node, followed, ({ value, property }) => property === undefined && isProcess(context, value, followed));
}

/** `process.env`, or a name for it: a variable, a destructured property or an import. */
function isEnv(context, expression, followed = new Set()) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") return propertyName(node) === "env" && isProcess(context, node.object);
  if (node?.type !== "Identifier") return false;
  const variable = variableOf(context, node);
  const [def] = variable?.defs ?? [];
  if (def?.type === "ImportBinding") {
    return processModules.has(def.parent.source.value) && def.node.imported?.name === "env";
  }
  if (def?.type !== "Variable") return false;
  return alwaysGiven(variable, node, followed, ({ value, property }) =>
    property === undefined ? isEnv(context, value, followed) : property === "env" && isProcess(context, value),
  );
}

/** `process.loadEnvFile`, which writes what a file holds into the environment. */
function isLoadEnvFile(context, expression) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") return propertyName(node) === "loadEnvFile" && isProcess(context, node.object);
  if (node?.type !== "Identifier") return false;
  const [def] = variableOf(context, node)?.defs ?? [];
  return def?.type === "ImportBinding" && processModules.has(def.parent.source.value) && def.node.imported?.name === "loadEnvFile";
}

/** The parts of an assignment target that are the environment or one of its variables. */
function envTargets(context, pattern) {
  const target = unwrapped(pattern);
  switch (target?.type) {
    case "ArrayPattern":
      return target.elements.flatMap((element) => (element ? envTargets(context, element) : []));
    case "ObjectPattern":
      return target.properties.flatMap((property) => envTargets(context, property.value ?? property.argument));
    case "RestElement":
      return envTargets(context, target.argument);
    case "AssignmentPattern":
      return envTargets(context, target.left);
    case "MemberExpression":
      // `process.env = x`, or a write to one of its variables. Reassigning an alias writes nothing.
      return isEnv(context, target) || isEnv(context, target.object) ? [target] : [];
    default:
      return [];
  }
}

/** What a write is to: a variable's name, `[expression]` for a computed one, `*` for all of them. */
function writtenName(context, key) {
  if (key?.type === "Literal") return String(key.value);
  return key ? `[${context.sourceCode.getText(key)}]` : "*";
}

function envName(context, target) {
  if (isEnv(context, target)) return "*";
  return target.computed ? writtenName(context, target.property) : target.property.name;
}

const noEnvWrite = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      // scripts/check-lint.ts reads the name between the backticks.
      write: "`{{name}}`: a write to process.env outlives the test. Pass the environment to what you start, or use a helper in tests/helpers/.",
    },
  },
  create(context) {
    const report = (node, name) => context.report({ node, messageId: "write", data: { name } });
    const written = (pattern) => {
      for (const target of envTargets(context, pattern)) report(target, envName(context, target));
    };
    return {
      AssignmentExpression: (node) => written(node.left),
      UpdateExpression: (node) => written(node.argument),
      "UnaryExpression[operator='delete']": (node) => written(node.argument),
      CallExpression: (node) => isLoadEnvFile(context, node.callee) && report(node, "*"),
      "ForOfStatement, ForInStatement": (node) => node.left.type !== "VariableDeclaration" && written(node.left),
      "CallExpression[callee.object.name=/^(Object|Reflect)$/][callee.property.name=/^(assign|set|defineProperty|defineProperties|deleteProperty)$/]":
        (node) => {
          const [target, key] = node.arguments;
          const several = ["assign", "defineProperties"].includes(node.callee.property.name);
          if (isEnv(context, target)) report(node, writtenName(context, several ? undefined : key));
        },
    };
  },
};

// --- A property without a fixed seed ------------------------------------------------------------

const seededProperty = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      seed: "Give fc.assert a fixed seed: `{ seed: 1 }`, a constant holding it, or a settings helper from helpers/.",
    },
  },
  create(context) {
    const namespaces = new Set();
    const asserts = new Set();
    /** The initialiser or function that `name` stands for in this file. */
    const definitionOf = (node) => {
      for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
        const variable = scope.set.get(node.name);
        if (!variable) continue;
        const [def] = variable.defs;
        if (def?.type === "ImportBinding") return { imported: def.parent.source.value };
        if (def?.type === "FunctionName") return { value: def.node };
        return { value: def?.node.init };
      }
      return {};
    };
    const seeded = (node, depth = 0) => {
      if (!node || depth > 5) return false;
      switch (node.type) {
        case "ObjectExpression":
          return node.properties.some((property) =>
            property.type === "SpreadElement"
              ? seeded(property.argument, depth + 1)
              : !property.computed &&
                (property.key.name ?? property.key.value) === "seed" &&
                !/Math\.|Date|random|crypto/i.test(context.sourceCode.getText(property.value)),
          );
        case "Identifier": {
          const { imported, value } = definitionOf(node);
          return imported ? /(^|\/)helpers\//.test(imported) : seeded(value, depth + 1);
        }
        case "CallExpression":
          return node.callee.type === "Identifier" && seeded(node.callee, depth + 1);
        case "ArrowFunctionExpression":
        case "FunctionExpression":
        case "FunctionDeclaration": {
          if (node.body.type !== "BlockStatement") return seeded(node.body, depth + 1);
          const returned = node.body.body.find((statement) => statement.type === "ReturnStatement");
          return seeded(returned?.argument, depth + 1);
        }
        case "TSAsExpression":
        case "TSSatisfiesExpression":
          return seeded(node.expression, depth + 1);
        default:
          return false;
      }
    };
    return {
      ImportDeclaration(node) {
        if (node.source.value !== "fast-check") return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.imported.name === "assert") asserts.add(specifier.local.name);
          else namespaces.add(specifier.local.name);
        }
      },
      CallExpression(node) {
        const { callee } = node;
        const isAssert =
          (callee.type === "Identifier" && asserts.has(callee.name)) ||
          (callee.type === "MemberExpression" && callee.property.name === "assert" && namespaces.has(callee.object.name));
        if (isAssert && !seeded(node.arguments[1])) context.report({ node: callee, messageId: "seed" });
      },
    };
  },
};

// --- Tests that check nothing -------------------------------------------------------------------

const testNames = /^(test|it)(\.(only|skip|todo|fixme|serial))?$/;
const testModules = new Set(["node:test", "test", "@playwright/test"]);
const assertModules = new Set(["node:assert", "node:assert/strict", "assert", "assert/strict"]);

/** A relative import of a file under tests/, such as a fixture that passes `test` on. */
const isTestHelper = (context, source) =>
  source.startsWith(".") && relative(context.cwd, resolve(dirname(context.filename), source)).split(sep)[0] === "tests";

/** Whether `callee` is a test function because an import made it one, under this or another name. */
function importedTest(context, expression, followed = new Set()) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") {
    const name = propertyName(node);
    if (["only", "serial"].includes(name)) return importedTest(context, node.object, followed);
    const [def] = node.object.type === "Identifier" ? (variableOf(context, node.object)?.defs ?? []) : [];
    return (
      (name === "test" || name === "it") &&
      def?.node.type === "ImportNamespaceSpecifier" &&
      testModules.has(def.parent.source.value)
    );
  }
  if (node?.type !== "Identifier") return false;
  const [def] = variableOf(context, node)?.defs ?? [];
  if (!def || followed.has(def)) return false;
  followed.add(def);
  if (def.type === "Variable") return def.node.id.type === "Identifier" && importedTest(context, def.node.init, followed);
  if (def.type !== "ImportBinding") return false;
  const source = def.parent.source.value;
  const imported = def.node.type === "ImportDefaultSpecifier" && source === "node:test" ? "test" : def.node.imported?.name;
  return (imported === "test" || imported === "it") && (testModules.has(source) || isTestHelper(context, source));
}

/**
 * `t.test(...)`, where `t` is the context a test body is given: its first parameter. A call on `t` or
 * `context` that is handed a function needs no such proof: `RegExp.test` never takes one.
 */
function isSubtest(context, node, seen = new Set()) {
  if (node.callee.type !== "MemberExpression" || propertyName(node.callee) !== "test") return false;
  const object = unwrapped(node.callee.object);
  if (object.type !== "Identifier") return false;
  if (/^(t|context)$/.test(object.name) && node.arguments.some(isFunction)) return true;
  const [def] = variableOf(context, object)?.defs ?? [];
  return def?.type === "Parameter" && def.node.params[0] === def.name && isTestBody(context, def.node, seen);
}

/** Whether a test call runs `fn`: written there, or passed to it by name. */
function isTestBody(context, fn, seen) {
  if (seen.has(fn)) return false;
  seen.add(fn);
  if (fn.parent.type === "CallExpression" && fn.parent.arguments.includes(fn)) return isTestCall(context, fn.parent, seen);
  const declaring = fn.id ? fn : fn.parent.type === "VariableDeclarator" ? fn.parent : undefined;
  return (declaring ? context.sourceCode.getDeclaredVariables(declaring) : []).some((variable) =>
    variable.references.some(({ identifier }) => {
      const call = identifier.parent;
      return call.type === "CallExpression" && call.arguments.includes(identifier) && isTestCall(context, call, seen);
    }),
  );
}

const isTestCall = (context, node, seen) =>
  isSubtest(context, node, seen) ||
  testNames.test(context.sourceCode.getText(node.callee)) ||
  importedTest(context, node.callee);

/** The body of a `test(...)` call, when `node` is one. */
function testBody(context, node) {
  return isTestCall(context, node) ? node.arguments.findLast(isFunction)?.body : undefined;
}

/** The body of the function a test call is handed by name, when the name can only stand for that one. */
function namedBody(context, node) {
  const last = node.arguments.at(-1);
  if (last?.type !== "Identifier" || !isTestCall(context, node)) return undefined;
  const variable = variableOf(context, last);
  if (variable?.defs.length !== 1) return undefined;
  const [def] = variable.defs;
  const writes = variable.references.filter((reference) => reference.isWrite()).length;
  if (def.type === "FunctionName") return writes === 0 ? def.node.body : undefined;
  const value = def.type === "Variable" && def.node.id === def.name ? unwrapped(def.node.init) : undefined;
  return isFunction(value) && writes === 1 ? value.body : undefined;
}

/**
 * The value of an expression that is the same on every run, as `{ value }`; undefined when it is
 * not known.
 */
function constant(context, expression) {
  const node = unwrapped(expression);
  switch (node?.type) {
    case "Literal":
      return { value: node.value };
    case "TemplateLiteral":
      return node.expressions.length === 0 ? { value: node.quasis[0].value.cooked } : undefined;
    case "Identifier":
      if (variableOf(context, node)?.defs.length) return undefined;
      return ["undefined", "NaN", "Infinity"].includes(node.name) ? { value: globalThis[node.name] } : undefined;
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return { value: node };
    case "ArrayExpression":
      return node.elements.every((element) => element && constant(context, element)) ? { value: node } : undefined;
    case "ObjectExpression":
      return node.properties.every((property) => property.value && !property.computed && constant(context, property.value))
        ? { value: node }
        : undefined;
    case "UnaryExpression": {
      const operand = constant(context, node.argument);
      if (!operand || typeof operand.value === "object") return undefined;
      const apply = { "!": (v) => !v, "-": (v) => -v, "+": (v) => +v, void: () => undefined, typeof: (v) => typeof v };
      return apply[node.operator] && { value: apply[node.operator](operand.value) };
    }
    case "BinaryExpression": {
      const [left, right] = [constant(context, node.left), constant(context, node.right)];
      const primitive = (side) => side && ["number", "string", "boolean"].includes(typeof side.value);
      if (!primitive(left) || !primitive(right)) return undefined;
      const apply = {
        "+": (a, b) => a + b,
        "-": (a, b) => a - b,
        "*": (a, b) => a * b,
        "===": (a, b) => a === b,
        "!==": (a, b) => a !== b,
        "<": (a, b) => a < b,
        ">": (a, b) => a > b,
        "<=": (a, b) => a <= b,
        ">=": (a, b) => a >= b,
      };
      return apply[node.operator] && { value: apply[node.operator](left.value, right.value) };
    }
    case "LogicalExpression": {
      const left = constant(context, node.left);
      if (!left) return undefined;
      const takesLeft = node.operator === "||" ? Boolean(left.value) : node.operator === "&&" ? !left.value : left.value != null;
      return takesLeft ? left : constant(context, node.right);
    }
    default:
      return undefined;
  }
}

/** A body that does nothing: no statement, or only constants to return. */
const isEmptyBody = (context, body) =>
  body.type === "BlockStatement"
    ? body.body.every(
        (statement) =>
          statement.type === "EmptyStatement" ||
          (statement.type === "ReturnStatement" && (!statement.argument || constant(context, statement.argument))),
      )
    : Boolean(constant(context, body));

/** An empty body that does not even answer: `{}` or `undefined`. */
const doesNothing = (context, body) =>
  isEmptyBody(context, body) &&
  (body.type === "BlockStatement"
    ? body.body.every((statement) => !statement.argument || constant(context, statement.argument).value === undefined)
    : constant(context, body).value === undefined);

const isText = (node) =>
  (node?.type === "Literal" && typeof node.value === "string") ||
  node?.type === "TemplateLiteral" ||
  (node?.type === "BinaryExpression" && node.operator === "+" && (isText(node.left) || isText(node.right)));

/** `test("name")`, with options at most. A skip or todo is the business of the skip allowlist. */
const hasNoBody = (context, node) =>
  (isSubtest(context, node) || importedTest(context, node.callee)) &&
  isText(node.arguments[0]) &&
  node.arguments.slice(1).every(
    (argument) =>
      argument.type === "ObjectExpression" &&
      !argument.properties.some((property) => ["skip", "todo"].includes(property.key?.name ?? property.key?.value)),
  );

const noEmptyTest = {
  meta: { type: "problem", schema: [], messages: { empty: "This test does nothing: it passes whatever the code does." } },
  create(context) {
    return {
      CallExpression(node) {
        const body = testBody(context, node) ?? namedBody(context, node);
        if (body ? isEmptyBody(context, body) : hasNoBody(context, node)) context.report({ node, messageId: "empty" });
      },
    };
  },
};

/** Which function of node:assert `callee` is, whatever it was imported as; `assert` itself is `ok`. */
function assertion(context, callee) {
  if (callee.type === "MemberExpression") {
    if (assertion(context, callee.object) !== "ok") return undefined;
    return propertyName(callee) === "strict" ? "ok" : propertyName(callee);
  }
  if (callee.type !== "Identifier") return undefined;
  const [def] = variableOf(context, callee)?.defs ?? [];
  if (def?.type !== "ImportBinding" || !assertModules.has(def.parent.source.value)) {
    return callee.name === "assert" ? "ok" : undefined;
  }
  const imported = def.node.imported?.name;
  return imported === undefined || imported === "default" || imported === "strict" ? "ok" : imported;
}

const equalities = new Set(["equal", "strictEqual", "deepEqual", "deepStrictEqual"]);

/** Whether `node` is only put in a variable that nothing reads. */
function isNeverRead(context, node) {
  const { parent } = node;
  const target =
    parent.type === "VariableDeclarator"
      ? parent.id
      : parent.type === "AssignmentExpression" && parent.parent.type === "ExpressionStatement"
        ? parent.left
        : undefined;
  if (target?.type !== "Identifier") return false;
  const variable = variableOf(context, target);
  // Another module may read, and await, what is exported.
  if (!variable || variable.defs[0]?.parent?.parent?.type === "ExportNamedDeclaration") return false;
  return !variable.references.some((reference) => reference.isRead());
}

const noVacuousAssertion = {
  meta: {
    type: "problem",
    schema: [],
    messages: { vacuous: "This assertion cannot fail.", unread: "Nothing waits for this assertion: await it." },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = assertion(context, node.callee);
        if ((name === "rejects" || name === "doesNotReject") && isNeverRead(context, node)) {
          context.report({ node, messageId: "unread" });
        }
        const [first, second] = node.arguments;
        const value = name && constant(context, first);
        if (!value) return;
        const alwaysTrue = name === "ok" && Boolean(value.value);
        const other = equalities.has(name) && constant(context, second);
        // An object written twice is two objects: equal only to a deep comparison, and not when it
        // holds a function, which that compares by reference.
        const isObject = typeof value.value === "object" && value.value !== null;
        const alwaysEqual =
          other &&
          ((context.sourceCode.getText(first) === context.sourceCode.getText(second) &&
            (!isObject || (name.startsWith("deep") && !contains(context, first, isFunction)))) ||
            (typeof value.value !== "object" && Object.is(value.value, other.value)));
        if (alwaysTrue || alwaysEqual) context.report({ node, messageId: "vacuous" });
      },
    };
  },
};

const testHasAssertion = {
  meta: {
    type: "suggestion",
    schema: [],
    messages: { none: "No assertion is visible in this test: assert the outcome, or name the helper that does `assert…`." },
  },
  create(context) {
    const tests = [];
    // Functions of this file that assert, so that a test which calls one is not reported.
    const local = new Map();
    const asserting = new Set();
    const checks = (node) =>
      node.type === "ThrowStatement" ||
      (node.type === "CallExpression" &&
        (/assert|expect/i.test(context.sourceCode.getText(node.callee)) ||
          assertion(context, node.callee) !== undefined ||
          asserting.has(node.callee.name)));
    return {
      FunctionDeclaration: (node) => node.id && local.set(node.id.name, node.body),
      "VariableDeclarator[id.type='Identifier']": (node) => isFunction(node.init) && local.set(node.id.name, node.init.body),
      CallExpression(node) {
        const body = testBody(context, node);
        if (body && !isEmptyBody(context, body)) tests.push({ node, body });
      },
      "Program:exit"() {
        for (let grown = true; grown; ) {
          grown = false;
          for (const [name, body] of local) {
            if (!asserting.has(name) && contains(context, body, checks)) grown = Boolean(asserting.add(name));
          }
        }
        for (const { node, body } of tests) {
          if (!contains(context, body, checks)) context.report({ node: node.callee, messageId: "none" });
        }
      },
    };
  },
};

export default {
  rules: {
    "no-swallowed-error": noSwallowedError,
    "no-env-write": noEnvWrite,
    "seeded-property": seededProperty,
    "no-empty-test": noEmptyTest,
    "no-vacuous-assertion": noVacuousAssertion,
    "test-has-assertion": testHasAssertion,
  },
};

// Rules that only report (docs/VERIFICATION.md, "A new gate starts in observe mode"); remove one
// here to enforce it. Most of what the first two find is a deliberate idiom or an assertion
// elsewhere. The third judges by shape whether a seed is fixed.
export const observing = ["blink/no-swallowed-error", "blink/test-has-assertion", "blink/seeded-property"];
