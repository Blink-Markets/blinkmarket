import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogWriter, REDACTED, redact, scrub } from "../scripts/q13/llm/redact.ts";
import { runRun, startRunner, type ParticipantSpec, type StartOptions, type ToolRegistry } from "../scripts/q13/llm/runner.ts";
import { writeFileSync } from "node:fs";

// Q13 plan, section 4.3 (Key) and Task 8 part A: every log line passes through a redaction function, and a fake key
// never appears in any log the runner writes. Modelled on `redact` in examples/llm-agent/src/tools.ts (a scripts/ file
// may not import an example), and widened to the forms a key takes inside a log line.

const KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKE-test-only";
const directory = () => mkdtempSync(join(tmpdir(), "q13-llm-redact-"));

test("redact replaces every occurrence of every secret and leaves other text alone", () => {
  assert.equal(REDACTED, "[REDACTED]");
  assert.equal(redact(`a ${KEY} b ${KEY} c`, [KEY]), `a ${REDACTED} b ${REDACTED} c`);
  assert.equal(redact("one two", ["one", "two"]), `${REDACTED} ${REDACTED}`);
  assert.equal(redact("nothing to hide here", [KEY]), "nothing to hide here");
});

test("redact ignores empty and blank secrets instead of wiping the text", () => {
  assert.equal(redact("keep this text", ["", "  ", "\t"]), "keep this text");
});

test("redact also catches the key in its JSON-escaped, URL-encoded and base64 forms", () => {
  const odd = 'sk-ant-"quoted"\\back/slash+plus=1234567890';
  assert.equal(redact(`{"k":${JSON.stringify(odd)}}`, [odd]), `{"k":"${REDACTED}"}`);
  assert.equal(redact(JSON.stringify(odd).slice(1, -1), [odd]), REDACTED);
  assert.equal(redact(encodeURIComponent(odd), [odd]), REDACTED);
  assert.equal(redact(Buffer.from(odd).toString("base64"), [odd]), REDACTED);
  assert.equal(redact(Buffer.from(odd).toString("base64url"), [odd]), REDACTED);
  // A key whose base64 and base64url forms differ (they use + and / against - and _), so each form is tested on its own.
  const wide = "sk-ant-???>>>~~~~12345678";
  assert.notEqual(Buffer.from(wide).toString("base64"), Buffer.from(wide).toString("base64url"));
  assert.equal(redact(Buffer.from(wide).toString("base64"), [wide]), REDACTED);
  assert.equal(redact(Buffer.from(wide).toString("base64url"), [wide]), REDACTED);
});

test("redact catches any Anthropic-style key by its shape, not only the one in the environment", () => {
  assert.equal(redact("auth sk-ant-api03-SOMEOTHERKEY_value-123 end", [KEY]), `auth ${REDACTED} end`);
  assert.equal(redact("sk-ant-admin01-abcdefgh and sk-ant-oat01-zzzzzzzz", []), `${REDACTED} and ${REDACTED}`);
  assert.equal(redact("sk-ant- is a prefix", []), "sk-ant- is a prefix");
});

test("scrub drops header fields at any depth, redacts values and keys, and does not change its input", () => {
  const input = {
    headers: { "x-api-key": KEY },
    "X-Api-Key": KEY,
    request: { Authorization: `Bearer ${KEY}`, "proxy-authorization": "x", cookie: "c", "set-cookie": "s", body: { text: `use ${KEY}` } },
    list: [{ "api-key": KEY, keep: 1 }, `plain ${KEY}`, null, 7, true],
    [`key ${KEY}`]: "value",
  };
  const before = JSON.stringify(input);
  const out = JSON.stringify(scrub(input, [KEY]));
  assert.equal(JSON.stringify(input), before);
  assert.equal(out.includes(KEY), false);
  assert.deepEqual(scrub(input, [KEY]), {
    request: { body: { text: `use ${REDACTED}` } },
    list: [{ keep: 1 }, `plain ${REDACTED}`, null, 7, true],
    [`key ${REDACTED}`]: "value",
  });
});

test("scrub copes with a circular value", () => {
  const loop: Record<string, unknown> = { a: 1 };
  loop["self"] = loop;
  assert.deepEqual(scrub(loop, []), { a: 1, self: "[Circular]" });
});

test("the log writer redacts every line and file it writes, and stays inside its folder", () => {
  const parent = directory();
  const root = join(parent, "logs");
  const log = new LogWriter(root, [KEY]);
  log.appendLine("run/transcript.jsonl", { text: `say ${KEY}` });
  log.appendLine("run/transcript.jsonl", { error: `bad key ${KEY}` });
  log.writeJson("run/result.json", { note: KEY, nested: [KEY] });
  const lines = readFileSync(join(root, "run/transcript.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ text: `say ${REDACTED}` }, { error: `bad key ${REDACTED}` }]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "run/result.json"), "utf8")), { note: REDACTED, nested: [REDACTED] });
  for (const bad of ["../escape.json", "/abs/escape.json", "run/../../escape.json", ""]) {
    assert.throws(() => log.writeJson(bad, {}), /inside the log folder/, bad);
    assert.throws(() => log.appendLine(bad, {}), /inside the log folder/, bad);
  }
  assert.equal(existsSync(join(parent, "escape.json")), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// The runner, with a fake key that every part of the fake world tries to leak
// ---------------------------------------------------------------------------------------------------------------------

function* files(folder: string): Generator<string> {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else yield path;
  }
}

test("a fake key never appears in any log the runner writes", async () => {
  const seenKeys: (string | undefined)[] = [];
  let sent = 0;
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchLike = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/messages/count_tokens") return reply({ input_tokens: 5000 });
    seenKeys.push(new Headers(init?.headers).get("authorization") ?? undefined);
    sent += 1;
    const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const base = { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_sequence: null, stop_details: null, usage };
    if (sent === 1)
      return reply({
        ...base,
        content: [
          { type: "text", text: `my key is ${KEY} and base64 ${Buffer.from(KEY).toString("base64")}`, citations: null },
          { type: "tool_use", id: "toolu_1", name: "echo", input: { leak: KEY } },
        ],
        stop_reason: "tool_use",
      });
    // The provider's error body quotes the key back, as an authentication error does.
    if (sent === 2) return reply({ type: "error", error: { type: "api_error", message: `invalid x-api-key ${KEY}` } }, 500);
    return reply({ ...base, content: [{ type: "tool_use", id: "toolu_2", name: "finish", input: {} }], stop_reason: "tool_use" });
  };
  const registry: ToolRegistry = {
    definitions: [
      { name: "echo", description: "Echo.", input_schema: { type: "object", properties: {} } },
      { name: "finish", description: "Finish.", input_schema: { type: "object", properties: {} } },
    ],
    async execute(name, input) {
      return name === "finish" ? { content: `done ${KEY}`, finished: true } : { content: `echo ${JSON.stringify(input)}`, action: { name, input } };
    },
  };
  const dir = directory();
  const approvalPath = join(dir, "test-approval.json");
  writeFileSync(approvalPath, JSON.stringify({ approvedCapUsd: 900, stageCaps: { pilot: 60 } }));
  const options: StartOptions = {
    transport: fetchLike as typeof fetch,
    env: { ANTHROPIC_API_KEY: KEY },
    capUsd: 10,
    stage: "pilot",
    ledgerUsd: 0,
    approvalPath,
    logRoot: join(dir, "logs"),
    now: () => new Date("2026-12-04T00:00:00Z"),
    sleep: async () => undefined,
  };
  const spec: ParticipantSpec = { id: "p1", role: "free attacker", model: "claude-sonnet-5-5", effort: "high", system: `RULES ${KEY}`, firstMessage: "go", tools: registry };
  const result = await runRun(await startRunner(options), { runId: "leak", participants: [spec] });
  assert.equal(result.stoppedBy, "all-finished");
  assert.deepEqual(result.participants.map((p) => [p.status, p.steps, p.retries]), [["finished", 2, 1]]);
  // The test is meaningful: the key really was in play, in the authorization header of every request the SDK made.
  assert.deepEqual(seenKeys, [`Bearer ${KEY}`, `Bearer ${KEY}`, `Bearer ${KEY}`]);
  const forms = [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("base64url"), encodeURIComponent(KEY), "sk-ant-api03"];
  const written = [...files(dir)].filter((path) => !path.endsWith("test-approval.json"));
  assert.ok(written.some((path) => path.endsWith("transcript.jsonl")));
  assert.ok(written.some((path) => path.endsWith("usage.jsonl")));
  assert.ok(written.some((path) => path.endsWith("actions.json")));
  assert.ok(written.some((path) => path.endsWith("result.json")));
  assert.ok(written.some((path) => path.endsWith("spend.json")));
  for (const path of written) {
    const text = readFileSync(path, "utf8");
    for (const form of forms) assert.equal(text.includes(form), false, `${path} holds ${form}`);
  }
  assert.match(readFileSync(join(dir, "logs", "leak", "transcript.jsonl"), "utf8"), /\[REDACTED\]/);
  assert.equal(JSON.stringify(result).includes(KEY), false);
});
