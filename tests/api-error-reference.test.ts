import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { judge, type Mode } from "../scripts/check-observe.ts";
import { buildApi } from "../apps/api/src/server.js";
import { ApiError, ErrorCode, generateOpenApi } from "../packages/schemas/src/index.js";

// The error reference (apps/web/content/docs/errors.md) names every error status and every error
// code the API answers. The answers are read from the sources that choose them, from the HTTP
// contracts, and, for the statuses the web framework chooses itself, from the running app.

/** Where an HTTP answer of the API is chosen. */
const servingFolders = ["apps/api/src", "packages/application/src", "packages/runtime/src"];
const page = "apps/web/content/docs/errors.md";

// What the contracts and the running app answer is exact, and blocks. What the sources spell out is
// read by the names of the calls that refuse, a judgement by shape: it observes
// (docs/VERIFICATION.md).
const sourceReadingMode: Mode = "observe";

interface Answers {
  statuses: Set<number>;
  codes: Set<string>;
  /** Refusals whose status or code is computed, so it cannot be read from the call. */
  computed: string[];
}

const refusers = new Set(["IdentityError", "refuse", "refusal", "fail"]);

/** The error answers a source file spells out. */
function answersIn(path: string, source: string, answers: Answers): void {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const known = new Set<string>(ErrorCode.options);
  const strings = (node: ts.Expression): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...strings(node.whenTrue), ...strings(node.whenFalse)];
    return [];
  };
  const visit = (node: ts.Node) => {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)) {
      const [status, code] = node.arguments ?? [];
      if (refusers.has(node.expression.text) && status && code) {
        if (ts.isNumericLiteral(status) && ts.isStringLiteralLike(code)) {
          answers.statuses.add(Number(status.text));
          answers.codes.add(code.text);
        } else {
          answers.computed.push(`${path}: ${status.getText(file)}`);
        }
      }
    }
    // reply.code(429)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "code") {
      const [status] = node.arguments;
      if (status && ts.isNumericLiteral(status) && Number(status.text) >= 400) answers.statuses.add(Number(status.text));
    }
    // { code: "RATE_LIMITED" }
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === "code") {
      for (const code of strings(node.initializer)) if (known.has(code)) answers.codes.add(code);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}

function noAnswers(): Answers {
  return { statuses: new Set(), codes: new Set(), computed: [] };
}

// Computed refusals, by file and status expression. A new one has to be added here, so that its
// statuses and codes are checked by hand.
const computedRefusals = [
  // Three wrappers: their callers pass literals, which are read at the call.
  "packages/application/src/forecasts.ts: status",
  "packages/application/src/identity.ts: status",
  // Errors thrown by the read store, mapped by a table in the same function: 400 INVALID_CURSOR,
  // 401 UNAUTHORIZED, 409 IDEMPOTENCY_CONFLICT and REQUEST_IN_PROGRESS.
  "packages/application/src/market-read.ts: status[code]!",
  "packages/application/src/rfq-relay.ts: status",
];
const computedCodes = ["INVALID_CURSOR", "UNAUTHORIZED", "IDEMPOTENCY_CONFLICT", "REQUEST_IN_PROGRESS"];

// Defect, to shrink: the content service spells these two codes, which ErrorCode does not have. The
// framework refuses such requests first, with INVALID_REQUEST, so the reference does not list them.
const codesOutsideErrorCode = ["PAYLOAD_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE"];

// Defect, to shrink: the framework answers a URL it cannot decode with a body of its own, not an
// ApiError, because the service sets no handler for it (packages/runtime/src/index.ts).
const statusesWithoutErrorShape = [400];

/** What the web framework answers before or instead of a handler. */
async function frameworkAnswers(): Promise<{ status: number; shaped: boolean }[]> {
  const app = buildApi({});
  const json = { "content-type": "application/json" };
  try {
    const probes = [
      app.inject({ method: "POST", url: "/v1/suggestions", headers: json, payload: "{" }),
      app.inject({ method: "GET", url: "/v1/markets/%zz" }),
      app.inject({ method: "GET", url: "/no-such-route" }),
      app.inject({ method: "POST", url: "/v1/suggestions", headers: json, payload: "x".repeat(70_000) }),
      app.inject({ method: "GET", url: "/v1/markets/" + "a".repeat(101) }),
      app.inject({ method: "POST", url: "/v1/suggestions", headers: { "content-type": "text/x-other" }, payload: "x" }),
    ];
    return (await Promise.all(probes)).map((response) => ({
      status: response.statusCode,
      shaped: ApiError.safeParse(response.json()).success,
    }));
  } finally {
    await app.close();
  }
}

/** The statuses of the page's status table and the codes it names anywhere. */
function documented(markdown: string): { statuses: Set<number>; codes: Set<string> } {
  return {
    statuses: new Set([...markdown.matchAll(/^\| (\d{3}) \|/gm)].map((row) => Number(row[1]))),
    codes: new Set([...markdown.matchAll(/`(?:\d{3} )?([A-Z][A-Z0-9_]+)`/g)].map((match) => match[1]!)),
  };
}

function missingFrom(markdown: string, statuses: Iterable<number>, codes: Iterable<string>): string[] {
  const has = documented(markdown);
  return [
    ...[...new Set(statuses)].filter((status) => !has.statuses.has(status)).map((status) => `status ${status}`),
    ...[...new Set(codes)].filter((code) => !has.codes.has(code)).map((code) => `code ${code}`),
  ].sort();
}

test("an answer the reference does not name is reported", () => {
  const answers = noAnswers();
  answersIn(
    "x.ts",
    `throw new IdentityError(409, "ROOT_PENDING");
     throw refuse(415, "UNSUPPORTED_MEDIA_TYPE", {});
     reply.code(501).send({ code: "NOT_IMPLEMENTED" });
     reply.code(200).send({ code: broken ? "INTERNAL_ERROR" : "not a code" });
     throw new IdentityError(status, code);`,
    answers,
  );
  assert.deepEqual([...answers.statuses].sort(), [409, 415, 501]);
  assert.deepEqual([...answers.codes].sort(), ["INTERNAL_ERROR", "NOT_IMPLEMENTED", "ROOT_PENDING", "UNSUPPORTED_MEDIA_TYPE"]);
  assert.deepEqual(answers.computed, ["x.ts: status"]);
  const sample = "| Status | Meaning |\n| --- | --- |\n| 409 | `ROOT_PENDING` |\n\nA `503 INTERNAL_ERROR`; 415 in a sentence.\n";
  assert.deepEqual(missingFrom(sample, answers.statuses, answers.codes), [
    "code NOT_IMPLEMENTED",
    "code UNSUPPORTED_MEDIA_TYPE",
    "status 415",
    "status 501",
  ]);
});

test("the error reference names every error status and code the API answers", async () => {
  const answers = noAnswers();
  for (const folder of servingFolders) {
    for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
      if (name.endsWith(".ts")) answersIn(`${folder}/${name}`, readFileSync(join(folder, name), "utf8"), answers);
    }
  }
  const contracts = Object.values(generateOpenApi().paths).flatMap((path) =>
    Object.values(path).flatMap((operation) => Object.keys((operation as { responses: object }).responses).map(Number)),
  );
  const framework = await frameworkAnswers();
  const shapeless = framework.filter((answer) => !answer.shaped).map((answer) => answer.status);
  assert.deepEqual(shapeless.sort(), statusesWithoutErrorShape, "answers without the error shape: see statusesWithoutErrorShape");

  const declared = [...contracts, ...framework.map((answer) => answer.status)].filter((status) => status >= 400);
  const markdown = readFileSync(page, "utf8");
  assert.ok(declared.includes(415), "the contracts and the app were not read");
  assert.deepEqual(missingFrom(markdown, declared, []), [], `name these in ${page}`);

  const spelled = [...answers.statuses].filter((status) => status >= 400);
  const known = new Set<string>(ErrorCode.options);
  const all = [...answers.codes, ...computedCodes];
  const codes = all.filter((code) => known.has(code));
  assert.ok(codes.length > 30 && spelled.length > 5, "the sources were not read");
  /** What one list holds and the other does not. */
  const differ = (found: string[], listed: string[], name: string) => [
    ...found.filter((item) => !listed.includes(item)).map((item) => `not in ${name}: ${item}`),
    ...listed.filter((item) => !found.includes(item)).map((item) => `no longer found, remove from ${name}: ${item}`),
  ];
  judge(
    sourceReadingMode,
    "error-reference",
    [
      ...differ(answers.computed, computedRefusals, "computedRefusals"),
      // A code the API answers belongs in ErrorCode (packages/schemas/src/core.ts).
      ...differ([...new Set(all.filter((code) => !known.has(code)))], codesOutsideErrorCode, "codesOutsideErrorCode"),
      ...missingFrom(markdown, spelled, codes),
    ],
    `name each status and code in ${page}; a computed refusal goes in computedRefusals once checked by hand`,
  );
});
