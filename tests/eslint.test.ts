import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { lintProblems } from "../scripts/check-lint.ts";

// What the rules of eslint.config.mjs refuse. `pnpm lint` runs them over tests/.

const root = fileURLToPath(new URL("..", import.meta.url));
const eslint = new ESLint({ cwd: root });

/** The rules that report `code`, read as the text of a test file of the TypeScript project. */
async function rules(code: string, filePath = "tests/brier.test.ts"): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result!.messages.map((message) => message.ruleId ?? message.message).sort();
}

const imports = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n';
const inTest = (body: string) => `${imports}test("t", async () => {\n${body}\n  assert.ok(Math.PI);\n});\n`;

test("a promise nothing waits for, and an await of no promise, are refused", async () => {
  assert.deepEqual(await rules(inTest("async function f() {}\n f();")), ["@typescript-eslint/no-floating-promises"]);
  assert.deepEqual(await rules(inTest("assert.rejects(async () => {});")), ["@typescript-eslint/no-floating-promises"]);
  // `void` says nobody waits, which in a test means the assertion cannot fail it.
  assert.deepEqual(await rules(inTest("void assert.rejects(async () => {});")), ["@typescript-eslint/no-floating-promises"]);
  assert.deepEqual(await rules(inTest("async function f() {}\n void f();")), ["@typescript-eslint/no-floating-promises"]);
  assert.deepEqual(await rules(inTest("const p = Promise.resolve();\n p.then(() => 1, () => 2);")), []);
  // With a rejection handled the promise cannot fail unseen (tests/postgres/rfq-relay.test.ts).
  assert.deepEqual(await rules(inTest("const p = Promise.resolve();\n void p.then(() => 1, () => 2);")), []);
  assert.deepEqual(await rules(inTest("await 1;")), ["@typescript-eslint/await-thenable"]);
  // A rejection check that is stored and never read is waited for by nobody.
  for (const body of [
    "const p = assert.rejects(async () => {});",
    "let p;\n p = assert.rejects(async () => {});",
    "const p = assert.doesNotReject(async () => {});",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-vacuous-assertion"], body);
  }
  for (const body of [
    "const p = assert.rejects(async () => {});\n await p;",
    "const all = [assert.rejects(async () => {})];\n await Promise.all(all);",
    "let p;\n p = assert.rejects(async () => {});\n await p;",
  ]) {
    assert.deepEqual(await rules(inTest(body)), [], body);
  }
  // Another module may await what is exported.
  for (const code of [
    "export const settled = assert.rejects(async () => {});",
    "export let settled;\nsettled = assert.rejects(async () => {});",
  ]) {
    assert.deepEqual(await rules(`${imports}${code}\n`), [], code);
  }
  // node:test waits for what it registers. The exception also covers an unawaited subtest, which
  // the runner itself fails.
  assert.deepEqual(await rules(`${imports}test("t", () => assert.ok(Math.PI));\n`), []);
});

test("a catch that drops the error is refused", async () => {
  for (const body of [
    "try { JSON.parse('{'); } catch {}",
    "try { JSON.parse('{'); } catch (error) { return; }",
    "await Promise.reject(new Error()).catch(() => undefined);",
    // A rejection handler that does nothing is a catch under another name.
    "await Promise.reject(new Error()).then(() => {}, () => {});",
    "await Promise.reject(new Error()).then(undefined, () => undefined);",
    "void Promise.reject(new Error()).then((value) => assert.ok(value), () => { return; });",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-swallowed-error"], body);
  }
  for (const body of [
    "try { JSON.parse('{'); } catch (error) { assert.ok(error); }",
    "try { JSON.parse('{'); } catch { throw new Error('bad'); }",
    "try { JSON.parse('{'); } catch { assert.fail('bad'); }",
    "await Promise.reject(new Error()).catch((error: unknown) => assert.ok(error));",
    // Its answer, or what it records, is something a later assertion can read.
    "await Promise.reject(new Error()).then(() => 'resolved', () => 'rejected');",
    "let failed = false;\n await Promise.reject(new Error()).then(() => {}, () => { failed = true; });\n assert.ok(failed);",
    "await Promise.reject(new Error()).then(() => {}, (error: unknown) => assert.ok(error));",
    // What the chain answers is read, so undefined says that it rejected (tests/helpers/lifecycle.ts).
    "const made = await Promise.reject(new Error()).then((value) => ({ value }), () => undefined);\n assert.ok(!made);",
  ]) {
    assert.deepEqual(await rules(inTest(body)), [], body);
  }
});

test("a write to process.env is refused outside tests/helpers/", async () => {
  for (const body of ["process.env.A = '1';", "process.env['A'] ??= '1';", "delete process.env.A;", "Object.assign(process.env, { A: '1' });", "process.env = {};"]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-env-write"], body);
  }
  assert.deepEqual(await rules(inTest("const env = { ...process.env, A: '1' };\n env.B = '2';")), []);
  // The environment under another name, and the other ways to write to it.
  for (const body of [
    "const e = process.env;\n e.B = '1';",
    "const e = process.env;\n const f = e;\n delete f.B;",
    "const { env } = process;\n env.B = '1';",
    "const e = process.env;\n Object.assign(e, { A: '1' });",
    "[process.env.A] = ['1'];",
    "({ a: process.env.A } = { a: '1' });",
    "for (process.env.A of ['1']) assert.ok(process.env.A);",
    "(process.env as Record<string, string>).A = '1';",
    "globalThis.process.env.A = '1';",
    "Object.defineProperties(process.env, {});",
    "process.loadEnvFile();",
    "const px = process;\n px.loadEnvFile('.env');",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-env-write"], body);
  }
  for (const [from, body] of [
    ['import { env } from "node:process";', "env.B = '1';"],
    ['import { env as settings } from "process";', "delete settings.B;"],
    ['import host from "node:process";', "host.env.B = '1';"],
    ['import * as host from "node:process";', "host.env.B = '1';"],
    ['import { loadEnvFile } from "node:process";', "loadEnvFile();"],
    ['import { loadEnvFile as load } from "process";', "load('.env');"],
    ['import host from "node:process";', "host.loadEnvFile();"],
  ] as const) {
    assert.deepEqual(await rules(`${from}\n${inTest(body)}`), ["blink/no-env-write"], `${from} ${body}`);
  }
  // A name stands for the environment, or for `process`, when every value it is given is that one.
  for (const body of [
    "let e;\n e = process.env;\n e.A = '1';",
    "let e = process.env;\n e = process.env;\n e.A = '1';",
    "const px = process;\n px.env.A = '1';",
    "let px;\n px = process;\n delete px.env.A;",
    "const px = process;\n const { env } = px;\n env.A = '1';",
    "let env;\n ({ env } = process);\n env.A = '1';",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-env-write"], body);
  }
  // Where the use and every write are in one function, a write placed after the use does not count.
  for (const body of [
    "let e = process.env;\n e.A = '1';\n e = { ...e };",
    "let e = process.env;\n for (const n of [1]) { e.A = String(n); e = { ...e }; }",
    "let px = process;\n px.env.A = '1';\n px = { ...px, env: {} };",
    "let e = process.env;\n const f = e;\n f.A = '1';\n e = {};",
    // The value being assigned is read before the write happens.
    "let e = process.env;\n e = Object.assign(e, { A: '1' });",
    // No write comes first, so all of them are asked: a loop runs the later one before the use.
    "let e;\n for (const n of [1, 2]) { if (e) e.A = String(n); e = process.env; }",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-env-write"], body);
  }
  for (const body of [
    // A hoisted function, written below the use, has already given the name a copy.
    "let e = process.env;\n reset();\n e.A = '1';\n function reset() { e = { ...e }; }",
    // Position, not execution: the second round writes the environment and is not seen.
    "let e = {};\n for (const n of [1, 2]) { e.A = String(n); e = process.env; }",
    "let e = process.env;\n e = { ...e };\n e.A = '1';",
    "let e;\n e = process.env;\n e = { ...e };\n e.A = '1';",
    "let { env } = process;\n env = { ...env };\n env.A = '1';",
    "let px = process;\n px = { ...px, env: {} };\n px.env.A = '1';",
    "for (const e of [process.env.A]) { const copy = { e }; copy.e = '2'; }",
    "const config = { loadEnvFile: () => 1 };\n config.loadEnvFile();",
  ]) {
    assert.deepEqual(await rules(inTest(body)), [], body);
  }
  assert.deepEqual(await rules(inTest("const e = process.env.A;\n const copy = { e };\n copy.e = '2';")), []);
  assert.deepEqual(await rules(inTest("const [a] = [process.env.A];\n let e = process.env;\n e = {};\n assert.ok(e, a);")), []);
  assert.deepEqual(await rules(inTest("process.env.A = '1';"), "tests/helpers/anvil.ts"), []);
});

test("a write to process.env names what it writes, which an allowlist entry can require", async () => {
  const forms: [string, string][] = [
    ["process.env.A = '1';", "A"],
    ["delete process.env['B'];", "B"],
    ["const e = process.env;\n e.C = '1';", "C"],
    ["const name = 'D';\n process.env[name] = '1';", "[name]"],
    ["Object.assign(process.env, {});", "*"],
    ["Reflect.set(process.env, 'E', '1');", "E"],
    ["process.env = {};", "*"],
    ["process.loadEnvFile();", "*"],
  ];
  for (const [body, name] of forms) {
    const [result] = await eslint.lintText(inTest(body), { filePath: "tests/brier.test.ts" });
    assert.deepEqual(result!.messages.map((message) => message.message.split(":")[0]), [`\`${name}\``], body);
  }
  const results = [{ filePath: `${root}tests/a.test.ts`, messages: [{ ruleId: "blink/no-env-write", severity: 2, line: 1, message: "`A`: a write" }] }];
  assert.deepEqual(lintProblems(root, results, [["tests/a.test.ts", "blink/no-env-write", ["A"], "why"]], new Set()).failures, []);
  assert.equal(lintProblems(root, results, [["tests/a.test.ts", "blink/no-env-write", ["B"], "why"]], new Set()).failures.length, 2);
});

test("a fast-check property needs a fixed seed", async () => {
  const property = (params: string, before = "") => `import * as fc from "fast-check";\n${imports}${before}test("t", async () => {\n  await fc.assert(fc.property(fc.nat(), (n) => assert.ok(n >= 0))${params});\n});\n`;
  // A computed key may not be `seed`, and a spread alone brings none.
  for (const code of [
    property(', { [seed]: 1 }', 'const seed = "numRuns";\n'),
    property(', { ["seed"]: 1 }'),
    property(", { ...{ numRuns: 5 } }"),
  ]) {
    assert.deepEqual(await rules(code), ["blink/seeded-property"], code);
  }
  for (const code of [property(""), property(", { numRuns: 5 }"), property(", { seed: Date.now() }"), property(", options", "const options = { numRuns: 5 };\n")]) {
    assert.deepEqual(await rules(code), ["blink/seeded-property"], code);
  }
  for (const code of [
    property(", { seed: 1 }"),
    property(', { "seed": 1 }'),
    property(", { seed: SEED, numRuns: 5 }", "const SEED = 1;\n"),
    property(", settings(5)", "const settings = (numRuns: number) => ({ seed: 1, numRuns });\n"),
    property(", { ...settings, numRuns: 5 }", 'import { settings } from "./helpers/property.ts";\n'),
  ]) {
    assert.deepEqual(await rules(code), [], code);
  }
});

test("an empty test, an assertion that cannot fail and a test without one are reported", async () => {
  assert.deepEqual(await rules(`${imports}test("t", () => {});\n`), ["blink/no-empty-test"]);
  for (const body of ["assert.ok(true);", "assert(1);", 'assert.equal("a", "a");']) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-vacuous-assertion"], body);
  }
  assert.deepEqual(await rules(`${imports}test("t", () => { JSON.parse("1"); });\n`), ["blink/test-has-assertion"]);
  assert.deepEqual(await rules(`${imports}const check = () => assert.ok(Math.PI);\ntest("t", () => { check(); });\n`), []);
});

test("a test that checks nothing is reported however it is written", async () => {
  const empty = [
    'test("t");',
    'test("t", { timeout: 1 });',
    'test("t", () => undefined);',
    'test("t", async () => void 0);',
    'test("t", () => null);',
    'test("t", () => { return; });',
    'test("t", async () => { ; });',
    'test("t", (t) => t.test("sub"));',
  ];
  for (const body of empty) {
    const found = (await rules(`${imports}${body}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, ["blink/no-empty-test"], body);
  }
  // An empty body passed by name is as empty as one written in the call.
  for (const body of [
    'const body = () => {};\ntest("t", body);',
    'function body() {}\ntest("t", body);',
    'test("t", { timeout: 1 }, body);\nasync function body() { return; }',
    'const body = async () => undefined;\ntest("t", body);',
  ]) {
    const found = (await rules(`${imports}${body}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, ["blink/no-empty-test"], body);
  }
  // Not when the name may stand for another body by then.
  for (const body of [
    'let body = () => {};\nbody = () => assert.ok(Math.PI);\ntest("t", body);',
    'function body() {}\nbody = () => assert.ok(Math.PI);\ntest("t", body);',
    'const run = (body = () => {}) => test("t", body);\nassert.ok(run);',
  ]) {
    const found = (await rules(`${imports}${body}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, [], body);
  }
  // A subtest is a `test` of the context a test body is given, under whatever name.
  for (const body of [
    'test("t", async (t) => { await t.test("sub", (inner) => inner.test("deeper")); });',
    'const body = async (t) => { await t.test("sub", () => {}); };\ntest("t", body);',
    'async function body(given) { await given.test("sub"); }\ntest("t", body);',
    // A helper handed the context, and a body behind a wrapper: a subtest by its name and its body.
    'const helper = async (t) => { await t.test("sub", () => {}); };\ntest("t", async (t) => { await helper(t); assert.ok(Math.PI); });',
    'test("t", wrap(async (t) => { await t.test("sub", () => {}); }));',
    'async function helper(context) { await context.test("sub", { timeout: 1 }, async () => {}); }\nassert.ok(helper);',
  ]) {
    const found = (await rules(`${imports}${body}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, ["blink/no-empty-test"], body);
  }
  // Another object's `test` method, such as a regular expression's, is not one.
  for (const body of [
    'const t = /a/;\ntest("t", () => assert.ok(t.test("a")));',
    'const context = /a/;\ntest("t", () => assert.ok(context.test("a")));',
    'test("t", ({ pattern }) => assert.ok(pattern.test("a")));',
    'const matches = (t) => t.test("a");\ntest("t", () => assert.ok(matches(/a/)));',
    'function body(t) { t.test("a", body); }\nassert.ok(body);',
  ]) {
    const found = (await rules(`${imports}${body}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, [], body);
  }
  // Imported under another name, from node:test or from a helper.
  for (const code of [
    'import { it as run } from "node:test";\nrun("t", () => {});',
    'import { it as run } from "node:test";\nrun("t");',
    'import * as runner from "node:test";\nrunner.test("t", () => {});',
    'import { test as check } from "./helpers/fixture.ts";\ncheck("t", () => {});',
    'import { test } from "node:test";\nconst run = test;\nrun("t", () => {});',
  ]) {
    const found = (await rules(`${code}\n`)).filter((rule) => rule === "blink/no-empty-test");
    assert.deepEqual(found, ["blink/no-empty-test"], code);
  }
  // Not a test without a body: a body passed by name, another function called `test`, a skip.
  for (const code of [
    `${imports}const body = () => assert.ok(Math.PI);\ntest("t", body);`,
    `${imports}test("t", () => assert.ok(Math.PI));\ntest.skip(Boolean(process.env.A), "why");`,
    'const test = (value: string) => value;\ntest("t");',
    'import { test } from "../scripts/brier.ts";\ntest("t");',
  ]) {
    assert.deepEqual((await rules(`${code}\n`)).filter((rule) => rule === "blink/no-empty-test"), [], code);
  }
});

test("an assertion on constants is reported, however it is imported or written", async () => {
  for (const body of [
    "assert.ok(!false);",
    "assert.ok(1 + 1);",
    "assert.ok(!!'a' || Math.PI);",
    "assert.ok([]);",
    "assert.ok({});",
    "assert.ok(() => Math.PI);",
    "assert.equal(-1, -1);",
    "assert.strictEqual(undefined, undefined);",
    "assert.deepEqual([1, 2], [1, 2]);",
    "assert.equal(1, 1.0);",
    "assert.strict.ok(true);",
  ]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-vacuous-assertion"], body);
  }
  for (const [from, body] of [
    ['import { ok } from "node:assert/strict";', "ok(true);"],
    ['import { ok as sure } from "node:assert";', "sure(!0);"],
    ['import { strictEqual as same } from "node:assert";', "same(2, 2);"],
    ['import { strict as check } from "node:assert";', "check.ok(true);"],
    ['import check from "assert";', "check(true);"],
  ] as const) {
    assert.deepEqual(await rules(`${from}\n${inTest(body)}`), ["blink/no-vacuous-assertion"], `${from} ${body}`);
  }
  // Two writings of an object are the same to a deep comparison only, and two of a function never.
  for (const body of [
    "assert.strictEqual([], []);",
    "assert.equal({}, {});",
    "assert.strictEqual(/a/, /a/);",
    "assert.strictEqual(() => 1, () => 1);",
    "assert.deepStrictEqual(() => 1, () => 1);",
    "assert.deepEqual([{ run: () => 1 }], [{ run: () => 1 }]);",
  ]) {
    assert.deepEqual(await rules(inTest(body)), [], body);
  }
  for (const body of ["assert.deepEqual([], []);", "assert.deepStrictEqual({ a: [/a/] }, { a: [/a/] });", "assert.strictEqual(null, null);"]) {
    assert.deepEqual(await rules(inTest(body)), ["blink/no-vacuous-assertion"], body);
  }
  // These can fail, or always do.
  for (const body of ["assert.ok(!Math.PI);", "assert.ok(false);", "assert.equal(1, 2);", "assert.ok([1].every(Boolean));", "assert.equal(Math.PI, Math.PI);"]) {
    assert.deepEqual(await rules(inTest(body)), [], body);
  }
});

test("what git ignores under tests/, such as a Playwright report, is not read", async () => {
  const probe = mkdtempSync(join(root, "tests/.lint-probe-"));
  try {
    for (const file of ["kept.js", "playwright-report/trace/bundle.js", "test-results/output.js"]) {
      mkdirSync(dirname(join(probe, file)), { recursive: true });
      writeFileSync(join(probe, file), "export {};\n");
    }
    const read = (await eslint.lintFiles([relative(root, probe)])).map((result) => relative(probe, result.filePath));
    assert.deepEqual(read, ["kept.js"]);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  for (const path of ["tests/browser/playwright-report/trace/index.js", "tests/browser/test-results/a.js", "tests/tmp/a.ts"]) {
    assert.equal(await eslint.isPathIgnored(path), true, path);
  }
  assert.equal(await eslint.isPathIgnored("tests/brier.test.ts"), false);
});

// docs/VERIFICATION.md: only a rule that states a fact about the code may block from the start.
test("a rule that infers what code means only reports; the others fail", async () => {
  const severities = async (code: string) => {
    const [result] = await eslint.lintText(code, { filePath: "tests/brier.test.ts" });
    return result!.messages.filter((message) => message.ruleId?.startsWith("blink/")).map((message) => [message.ruleId, message.severity]);
  };
  // Whether a seed expression is fixed is read from its text and from where a helper comes.
  const unseeded = `import * as fc from "fast-check";\n${imports}test("t", async () => {\n  await fc.assert(fc.property(fc.nat(), (n) => assert.ok(n >= 0)));\n});\n`;
  assert.deepEqual(await severities(unseeded), [["blink/seeded-property", 1]]);
  assert.deepEqual(await severities(inTest("process.env.A = '1';")), [["blink/no-env-write", 2]]);
  assert.deepEqual(await severities(`${imports}test("t", () => {});\n`), [["blink/no-empty-test", 2]]);
});

test("a disable comment does not silence a rule", async () => {
  const found = await rules(inTest("// eslint-disable-next-line blink/no-env-write\n process.env.A = '1';"));
  assert.ok(found.includes("blink/no-env-write"), found.join());
});

test("errors above the allowlist fail, observed rules only report, and the list only shrinks", () => {
  const message = (ruleId: string, severity: 1 | 2) => ({ ruleId, severity, line: 3, message: "m" });
  const results = [{ filePath: `${root}tests/a.test.ts`, messages: [message("x/strict", 2), message("x/strict", 2), message("x/watched", 1)] }];
  const { failures, observed } = lintProblems(root, results, [
    ["tests/a.test.ts", "x/strict", 2, "why"],
    ["tests/gone.test.ts", "x/watched", 1, "why"],
  ], new Set(["x/watched"]));
  assert.deepEqual(failures, []);
  assert.equal(observed.length, 2, observed.join("\n"));
  const strict = lintProblems(root, results, [["tests/a.test.ts", "x/strict", 3, "why"]], new Set(["x/watched"]));
  assert.match(strict.failures.join(), /the allowlist says 3, the file has 2/);
  const parse = lintProblems(root, [{ filePath: `${root}tests/a.test.ts`, messages: [{ ruleId: null, severity: 2, line: 1, message: "Parsing error" }] }], [], new Set());
  assert.match(parse.failures.join(), /Parsing error/);
});
