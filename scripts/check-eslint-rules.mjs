// The repository's own ESLint rules for tests/ (eslint.config.mjs). Each one refuses a way a test
// can pass without having checked anything, or can disturb the tests that run after it.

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

const noSwallowedError = {
  meta: {
    type: "problem",
    schema: [],
    messages: { swallowed: "This catch neither uses nor rethrows what it caught, so any error passes here." },
  },
  create(context) {
    return {
      CatchClause(node) {
        if (node.param && !unused(context, node)) return;
        if (!contains(context, node.body, fails(context))) context.report({ node, messageId: "swallowed" });
      },
      "CallExpression[callee.property.name='catch']"(node) {
        const [handler] = node.arguments;
        if (!isFunction(handler)) return;
        if (handler.params.length > 0 && !unused(context, handler)) return;
        if (!contains(context, handler.body, fails(context))) context.report({ node: handler, messageId: "swallowed" });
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

/** `process`, however it was reached. */
function isProcess(context, expression) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") return node.object.name === "globalThis" && propertyName(node) === "process";
  if (node?.type !== "Identifier") return false;
  if (node.name === "process") return true;
  const [def] = variableOf(context, node)?.defs ?? [];
  return def?.type === "ImportBinding" && processModules.has(def.parent.source.value) && def.node.type !== "ImportSpecifier";
}

/** `process.env`, or a name for it: a `const`, a destructured property or an import. */
function isEnv(context, expression, followed = new Set()) {
  const node = unwrapped(expression);
  if (node?.type === "MemberExpression") return propertyName(node) === "env" && isProcess(context, node.object);
  if (node?.type !== "Identifier") return false;
  const [def] = variableOf(context, node)?.defs ?? [];
  if (!def || followed.has(def)) return false;
  followed.add(def);
  if (def.type === "ImportBinding") {
    return processModules.has(def.parent.source.value) && def.node.imported?.name === "env";
  }
  if (def.type !== "Variable") return false;
  const { id, init } = def.node;
  if (id.type === "Identifier") return isEnv(context, init, followed);
  return (
    id.type === "ObjectPattern" &&
    isProcess(context, init) &&
    id.properties.some((property) => property.key?.name === "env" && property.value === def.name)
  );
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

const noEnvWrite = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      write: "A write to process.env outlives the test. Pass the environment to what you start, or use a helper in tests/helpers/.",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "write" });
    const written = (node, target) => envTargets(context, target).length > 0 && report(node);
    return {
      AssignmentExpression: (node) => written(node, node.left),
      UpdateExpression: (node) => written(node, node.argument),
      "UnaryExpression[operator='delete']": (node) => written(node, node.argument),
      "ForOfStatement, ForInStatement": (node) => node.left.type !== "VariableDeclaration" && written(node, node.left),
      "CallExpression[callee.object.name=/^(Object|Reflect)$/][callee.property.name=/^(assign|set|defineProperty|defineProperties|deleteProperty)$/]":
        (node) => isEnv(context, node.arguments[0]) && report(node),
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
              : property.key.name === "seed" && !/Math\.|Date|random|crypto/i.test(context.sourceCode.getText(property.value)),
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

/** The body of a `test(...)` call, when `node` is one. */
function testBody(context, node) {
  const subtest = node.callee.type === "MemberExpression" && /^(t|context)\.test$/.test(context.sourceCode.getText(node.callee));
  if (!subtest && !testNames.test(context.sourceCode.getText(node.callee))) return undefined;
  return node.arguments.findLast(isFunction)?.body;
}

const noEmptyTest = {
  meta: { type: "problem", schema: [], messages: { empty: "This test has an empty body: it passes whatever the code does." } },
  create(context) {
    return {
      CallExpression(node) {
        const body = testBody(context, node);
        if (body?.type === "BlockStatement" && body.body.length === 0) context.report({ node, messageId: "empty" });
      },
    };
  },
};

const noVacuousAssertion = {
  meta: { type: "problem", schema: [], messages: { vacuous: "This assertion cannot fail." } },
  create(context) {
    const constant = (node) => node?.type === "Literal" || (node?.type === "TemplateLiteral" && node.expressions.length === 0);
    return {
      CallExpression(node) {
        const name = context.sourceCode.getText(node.callee);
        const [first, second] = node.arguments;
        const alwaysTrue = /^assert(\.ok)?$/.test(name) && constant(first) && Boolean(first.value ?? first.quasis);
        const alwaysEqual =
          /^assert\.(equal|strictEqual|deepEqual|deepStrictEqual)$/.test(name) &&
          constant(first) &&
          constant(second) &&
          context.sourceCode.getText(first) === context.sourceCode.getText(second);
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
        (/assert|expect/i.test(context.sourceCode.getText(node.callee)) || asserting.has(node.callee.name)));
    return {
      FunctionDeclaration: (node) => node.id && local.set(node.id.name, node.body),
      "VariableDeclarator[id.type='Identifier']": (node) => isFunction(node.init) && local.set(node.id.name, node.init.body),
      CallExpression(node) {
        const body = testBody(context, node);
        if (body && !(body.type === "BlockStatement" && body.body.length === 0)) tests.push({ node, body });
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

// Rules that only report (docs/VERIFICATION.md, "A new gate starts in observe mode"). Most of what
// these two find is a deliberate idiom or an assertion elsewhere; remove one here to enforce it.
export const observing = ["blink/no-swallowed-error", "blink/test-has-assertion"];
