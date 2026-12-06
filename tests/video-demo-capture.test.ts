import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { convertRun, captureFromDir, DemoCaptureError, EVENT_MAP } from "../video/scripts/demo-capture.ts";
import { parseRun } from "../video/src/demo/run.ts";

// Obviously fake values only: addresses of repeated digits, hashes of a recognisable pattern.
const T0 = Date.parse("2030-01-01T10:00:00.000Z");
const ts = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const line = (agent: string, seconds: number, event: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: ts(seconds), agent, event, ...fields });
const HASH = (n: number) => "0x" + String(n).padStart(8, "0") + "ab".repeat(28);
const ADDRESS = (n: number) => "0x" + String(n).padStart(40, "0");

const summary = {
  agents: [
    { name: "creator-1", roles: ["creator"], address: ADDRESS(1) },
    { name: "maker-1", roles: ["maker"], address: ADDRESS(2) },
    { name: "trader-1", roles: ["trader"], address: ADDRESS(3) },
    { name: "keeper-1", roles: ["keeper", "challenger"], address: ADDRESS(4) },
    { name: "proposer-1", roles: ["proposer"], address: ADDRESS(5) },
    { name: "forecaster-1", roles: ["forecaster"], address: ADDRESS(6) },
    { name: "observer-1", roles: ["observer"], address: ADDRESS(7) },
  ],
  totals: { events: 40, tx: 5, counts: { filled: 1, market_created: 1 } },
  invariants: { ok: true, failures: [], facts: { markets: 1, lagSeconds: 0 } },
  stoppedAt: ts(100),
  reason: "duration",
};

const logs = (): Record<string, string> => ({
  "creator-1": [
    line("creator-1", 0, "started", { roles: ["creator"] }),
    line("creator-1", 0.5, "faucet_claimed"),
    line("creator-1", 2, "market_created", { key: "q1", marketId: "7", specHash: HASH(9), maxPairs: "30" }),
  ].join("\n"),
  "keeper-1": [
    line("keeper-1", 30, "open", { marketId: "7" }),
    line("keeper-1", 90, "finalize_unchallenged", { marketId: "7" }),
  ].join("\n"),
  "maker-1": [
    line("maker-1", 31, "deposited", { micros: "1000000", txHash: HASH(1) }),
    line("maker-1", 32, "quote_posted", { rfqId: "r1", marketId: "7", side: "YES", priceBps: 6150 }),
    line("maker-1", 33, "quote_posted", { rfqId: "r2", marketId: "7", side: "YES", priceBps: 6100 }),
  ].join("\n"),
  "trader-1": [
    line("trader-1", 34, "fill_sent", { marketId: "7", side: "YES", quantity: "10", priceBps: "6150" }),
    line("trader-1", 35, "filled", { marketId: "7", digest: HASH(2), txHash: HASH(3) }),
    line("trader-1", 95, "redeemed", { marketId: "7", txHash: HASH(4), finalOutcome: "YES", payoutMicros: "10000000" }),
  ].join("\n"),
  "forecaster-1": line("forecaster-1", 40, "forecast_submitted", { marketId: "7", windowId: "w", kind: "analysis", probabilityBps: 7200, digest: HASH(5), contentHash: HASH(6) }),
  "proposer-1": line("proposer-1", 60, "proposed", { marketId: "7", outcome: "YES", evidenceHash: HASH(7) }),
});

test("each runtime event name maps to the stated step", () => {
  const { run } = convertRun({ logs: logs(), summary });
  assert.deepEqual(run.events.map((e) => [e.kind, e.agent, e.t]), [
    ["created", "creator-1", 2],
    ["opened", "keeper-1", 30],
    ["quote", "maker-1", 32],
    ["fill", "trader-1", 35],
    ["forecast", "forecaster-1", 40],
    ["closed", "", 60],
    ["proposal", "proposer-1", 60],
    ["final", "keeper-1", 90],
    ["redeemed", "trader-1", 95],
  ]);
  const by = (kind: string) => run.events.find((e) => e.kind === kind)!;
  assert.deepEqual([by("created").market, by("created").pairs], ["7", "30"]);
  assert.deepEqual([by("quote").side, by("quote").priceBps, by("quote").repeats], ["YES", 6150, 1]);
  assert.deepEqual([by("fill").side, by("fill").quantity, by("fill").priceBps, by("fill").tx], ["YES", "10", 6150, "0x00000003"]);
  assert.equal(by("forecast").probabilityBps, 7200);
  assert.equal(by("closed").derived, true);
  assert.equal(by("proposal").outcome, "YES");
  assert.equal(by("final").how, "unchallenged");
  assert.deepEqual([by("redeemed").payoutMicros, by("redeemed").outcome, by("redeemed").tx], ["10000000", "YES", "0x00000004"]);
});

test("the mapping covers the dispute events and names every runtime event it reads", () => {
  assert.deepEqual(Object.keys(EVENT_MAP).sort(), [
    "appealed", "challenged", "committed", "filled", "finalize_dispute", "finalize_timeout", "finalize_unchallenged",
    "fill_sent", "forecast_submitted", "market_created", "open", "proposed", "quote_posted", "redeemed", "revealed", "settle_round",
  ].sort());
  const extra = {
    "keeper-1": [
      line("keeper-1", 30, "finalize_timeout", { marketId: "7" }),
      line("keeper-1", 31, "finalize_dispute", { marketId: "7", disputeId: "3" }),
      line("keeper-1", 32, "settle_round", { marketId: "7", disputeId: "3" }),
    ].join("\n"),
    "challenger-1": line("challenger-1", 33, "challenged", { marketId: "7", kind: "RESULT" }),
    "proposer-1": line("proposer-1", 34, "appealed", { marketId: "7", bond: "2000000" }),
    "juror-1": [line("juror-1", 35, "committed", { vote: "3:1" }), line("juror-1", 36, "revealed", { vote: "3:1" })].join("\n"),
  };
  const withRoster = { ...summary, agents: [...summary.agents, { name: "challenger-1", roles: ["challenger"], address: ADDRESS(8) }, { name: "juror-1", roles: ["juror"], address: ADDRESS(9) }] };
  const { run } = convertRun({ logs: extra, summary: withRoster });
  assert.deepEqual(run.events.map((e) => [e.kind, e.how ?? e.phase ?? ""]), [
    ["final", "timeout"], ["final", "dispute"], ["round", ""], ["challenge", ""], ["appeal", ""], ["vote", "commit"], ["vote", "reveal"],
  ]);
});

test("events are ordered by time, then by input order, whatever the file order", () => {
  const reversed = Object.fromEntries(Object.entries(logs()).reverse());
  assert.deepEqual(convertRun({ logs: reversed, summary }).run.events.map((e) => e.t), convertRun({ logs: logs(), summary }).run.events.map((e) => e.t));
  const times = convertRun({ logs: reversed, summary }).run.events.map((e) => e.t);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("only whitelisted names and fields reach the output", () => {
  const noisy = logs();
  noisy["trader-1"] += "\n" + line("trader-1", 36, "filled", { marketId: "7", digest: HASH(2), txHash: HASH(8), note: "do not copy", rpc: "x" });
  noisy["maker-1"] += "\n" + line("maker-1", 36, "api_key_issued", { keyId: "k1" }) + "\n" + line("maker-1", 37, "tick_error", { message: "something" });
  const { run } = convertRun({ logs: noisy, summary });
  const text = JSON.stringify(run);
  assert.doesNotMatch(text, /do not copy|api_key|keyId|tick_error|something|"rpc"|evidenceHash|specHash|digest|contentHash/);
  assert.deepEqual([...new Set(run.events.flatMap((e) => Object.keys(e)))].sort(), [
    "agent", "derived", "how", "kind", "market", "outcome", "pairs", "payoutMicros", "priceBps", "probabilityBps", "quantity", "repeats", "side", "t", "tx",
  ]);
});

test("addresses and hashes are shortened and the output is safe to commit as input", () => {
  const { run } = convertRun({ logs: logs(), summary });
  assert.deepEqual(run.agents.map((a) => a.address), Array.from({ length: 6 }, (_, i) => `0x${"0000"}…${String(i + 1).padStart(4, "0")}`));
  assert.doesNotMatch(JSON.stringify(run), /0x[0-9a-fA-F]{11,}|:\/\//);
  assert.deepEqual(parseRun(JSON.parse(JSON.stringify(run))), run);
});

test("agents keep the roles the video knows and drop the rest", () => {
  const { run } = convertRun({ logs: logs(), summary });
  assert.deepEqual(run.agents.map((a) => [a.name, a.roles]), [
    ["creator-1", ["creator"]], ["maker-1", ["maker"]], ["trader-1", ["trader"]],
    ["keeper-1", ["keeper", "challenger"]], ["proposer-1", ["proposer"]], ["forecaster-1", ["forecaster"]],
  ]);
});

test("the summary gives the checks, and the counts fall back to the events", () => {
  const { run } = convertRun({ logs: logs(), summary });
  assert.equal(run.sample, false);
  assert.deepEqual(run.summary, { invariantsPassed: true, failures: 0, markets: 1, fills: 1, agents: 6, transactions: 5, events: 40, durationSeconds: 100 });
  const bare = { ...summary, totals: undefined, invariants: { ok: false, failures: ["a", "b"], facts: {} } };
  const fallback = convertRun({ logs: logs(), summary: bare }).run.summary;
  assert.deepEqual([fallback.invariantsPassed, fallback.failures, fallback.markets, fallback.fills], [false, 2, 1, 1]);
});

test("a malformed line is skipped and counted, and does not stop the conversion", () => {
  const broken = logs();
  broken["trader-1"] = "Error: crash stack at file.ts:1\n" + broken["trader-1"] + '\n{"ts":"not a time","agent":"x","event":"filled"}\n{"event":"filled"}\n[1,2]\n';
  const { run, skippedLines } = convertRun({ logs: broken, summary });
  assert.equal(skippedLines, 4);
  assert.equal(run.events.filter((e) => e.kind === "fill").length, 1);
});

test("a redemption that only found an earlier redemption is not a step", () => {
  const input = logs();
  input["trader-1"] += "\n" + line("trader-1", 96, "redeemed", { marketId: "8", alreadyRedeemed: true });
  assert.equal(convertRun({ logs: input, summary }).run.events.filter((e) => e.kind === "redeemed").length, 1);
});

test("a fill without its fill_sent keeps the step with no figures", () => {
  const input = logs();
  input["trader-1"] = line("trader-1", 35, "filled", { marketId: "7", digest: HASH(2), txHash: HASH(3) });
  const fill = convertRun({ logs: input, summary }).run.events.find((e) => e.kind === "fill")!;
  assert.deepEqual([fill.side, fill.quantity, fill.priceBps, fill.tx], [undefined, undefined, undefined, "0x00000003"]);
});

test("secrets are refused: literal values, secret-named fields, mnemonics, credentialed URLs", () => {
  const refuse = (mutate: (input: Record<string, string>) => void, secrets: string[] = []) => {
    const input = logs();
    mutate(input);
    assert.throws(() => convertRun({ logs: input, summary, secrets }), (error: unknown) => error instanceof DemoCaptureError && error.code === "SECRET_IN_LOGS" && !/hunter2|abandon|SECRETVALUE/.test(error.message));
  };
  refuse((i) => { i["maker-1"] += "\nplain text with SECRETVALUE-123456 inside"; }, ["SECRETVALUE-123456"]);
  refuse((i) => { i["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { privateKey: "hunter2" }); });
  refuse((i) => { i["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { nested: { apiKey: "hunter2" } }); });
  refuse((i) => { i["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { phrase: "abandon ".repeat(11) + "about" }); });
  refuse((i) => { i["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { url: "https://user:hunter2@host.example/path" }); });
  refuse((i) => { i["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { url: "https://host.example/rpc?apikey=hunter2" }); });
  // The logger's own masking is fine, and a short literal is not treated as a secret.
  const ok = logs();
  ok["maker-1"] += "\n" + line("maker-1", 40, "tick_error", { privateKey: "[redacted]" });
  assert.doesNotThrow(() => convertRun({ logs: ok, summary, secrets: ["ab"] }));
});

test("a run with no usable events or no invariants is refused", () => {
  assert.throws(() => convertRun({ logs: { a: "garbage" }, summary }), (e: unknown) => e instanceof DemoCaptureError && e.code === "NO_EVENTS");
  assert.throws(() => convertRun({ logs: logs(), summary: { agents: summary.agents } }), (e: unknown) => e instanceof DemoCaptureError && e.code === "BAD_SUMMARY");
  assert.throws(() => convertRun({ logs: logs(), summary: "nope" }), (e: unknown) => e instanceof DemoCaptureError && e.code === "BAD_SUMMARY");
});

test("the CLI reads a run directory and writes the run file, and refuses a secret", async () => {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp/demo-capture-"));
  try {
    await mkdir(join(dir, "run", "logs"), { recursive: true });
    for (const [name, text] of Object.entries(logs())) await writeFile(join(dir, "run", "logs", `${name}.jsonl`), text + "\n");
    await writeFile(join(dir, "run", "summary.json"), JSON.stringify(summary));
    const fromDir = await captureFromDir(join(dir, "run"), []);
    assert.equal(fromDir.run.events.length, 9);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const out = join(dir, "out", "run.json");
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("video/scripts/demo-capture.ts"), join(dir, "run"), "--out", out], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(parseRun(JSON.parse(await readFile(out, "utf8"))), fromDir.run);
    assert.match(result.stdout, /9 steps/);
    await writeFile(join(dir, "run", "logs", "maker-1.jsonl"), line("maker-1", 1, "tick_error", { password: "hunter2" }) + "\n");
    const refused = spawnSync(process.execPath, ["--import", "tsx", resolve("video/scripts/demo-capture.ts"), join(dir, "run"), "--out", join(dir, "out", "second.json")], { encoding: "utf8", env });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /SECRET_IN_LOGS/);
    assert.doesNotMatch(refused.stderr + refused.stdout, /hunter2/);
    await assert.rejects(readFile(join(dir, "out", "second.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const REFUSED = (code: string) => (error: unknown) => error instanceof DemoCaptureError && error.code === code;

test("logs of more than one run are refused: a second started event, a long gap, events outside the summary window", () => {
  const twice = logs();
  twice["maker-1"] = line("maker-1", 0, "started") + "\n" + twice["maker-1"] + "\n" + line("maker-1", 50, "started");
  assert.throws(() => convertRun({ logs: twice, summary }), REFUSED("APPENDED_LOGS"));
  // One started event per agent is the normal case.
  const once = logs();
  once["maker-1"] = line("maker-1", 0, "started") + "\n" + once["maker-1"];
  assert.doesNotThrow(() => convertRun({ logs: once, summary }));

  const gap = logs();
  gap["trader-1"] += "\n" + line("trader-1", 95 + 16 * 60, "tick_error");
  assert.throws(() => convertRun({ logs: gap, summary: { ...summary, stoppedAt: ts(95 + 17 * 60) } }), REFUSED("APPENDED_LOGS"));
  const edge = logs();
  edge["trader-1"] += "\n" + line("trader-1", 95 + 15 * 60, "tick_error");
  assert.doesNotThrow(() => convertRun({ logs: edge, summary: { ...summary, stoppedAt: ts(95 + 16 * 60) } }));

  const windowed = { ...summary, startedAt: ts(0), stoppedAt: ts(100) };
  assert.doesNotThrow(() => convertRun({ logs: logs(), summary: windowed }));
  assert.throws(() => convertRun({ logs: logs(), summary: { ...windowed, startedAt: ts(20) } }), REFUSED("APPENDED_LOGS"));
  assert.throws(() => convertRun({ logs: logs(), summary: { ...windowed, stoppedAt: ts(80) } }), REFUSED("APPENDED_LOGS"));
  // With only one end of the window, the window check does not apply.
  assert.doesNotThrow(() => convertRun({ logs: logs(), summary: { ...summary, stoppedAt: undefined, startedAt: ts(20) } }));
});

test("a quiet stretch longer than the default gap is refused, and accepted when the gap limit is raised", () => {
  const quiet = logs();
  quiet["trader-1"] += "\n" + line("trader-1", 95 + 70 * 60, "tick_error");
  const long = { ...summary, stoppedAt: ts(95 + 71 * 60) };
  let message = "";
  assert.throws(() => convertRun({ logs: quiet, summary: long }), (error: unknown) => {
    message = error instanceof Error ? error.message : "";
    return error instanceof DemoCaptureError && error.code === "APPENDED_LOGS";
  });
  assert.match(message, /70 minutes/);
  assert.match(message, /--since/);
  assert.match(message, /--max-gap/);
  assert.doesNotThrow(() => convertRun({ logs: quiet, summary: long, maxGapMinutes: 90 }));
  assert.throws(() => convertRun({ logs: quiet, summary: long, maxGapMinutes: 60 }), REFUSED("APPENDED_LOGS"));
});

test("the CLI takes --max-gap, and a missing or invalid value for --max-gap or --since exits 1", async () => {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp/demo-capture-"));
  try {
    await mkdir(join(dir, "run", "logs"), { recursive: true });
    const input = logs();
    input["trader-1"] += "\n" + line("trader-1", 95 + 70 * 60, "tick_error");
    for (const [name, text] of Object.entries(input)) await writeFile(join(dir, "run", "logs", `${name}.jsonl`), text + "\n");
    await writeFile(join(dir, "run", "summary.json"), JSON.stringify({ ...summary, stoppedAt: ts(95 + 71 * 60) }));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const script = resolve("video/scripts/demo-capture.ts");
    const out = join(dir, "out", "run.json");
    const run = (...extra: string[]) => spawnSync(process.execPath, ["--import", "tsx", script, join(dir, "run"), "--out", out, ...extra], { encoding: "utf8", env });
    const refused = run();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /APPENDED_LOGS/);
    assert.match(refused.stderr, /--max-gap/);
    await assert.rejects(readFile(out));
    const ok = run("--max-gap", "90");
    assert.equal(ok.status, 0, ok.stderr);
    await readFile(out);
    await rm(join(dir, "out"), { recursive: true, force: true });
    for (const bad of [["--max-gap"], ["--max-gap", "0"], ["--max-gap", "-5"], ["--max-gap", "soon"], ["--max-gap", "--since"], ["--since"], ["--since", "--max-gap", "90"]]) {
      const result = run(...bad);
      assert.equal(result.status, 1, bad.join(" "));
      assert.match(result.stderr, /--max-gap|--since/, bad.join(" "));
      assert.doesNotMatch(result.stderr, /APPENDED_LOGS/, bad.join(" "));
      await assert.rejects(readFile(out));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--since drops earlier lines, so the appended logs of an earlier run no longer count", () => {
  const input = logs();
  const earlier = [line("maker-1", -7200, "started"), line("maker-1", -7190, "quote_posted", { marketId: "3", side: "NO", priceBps: 4000 })].join("\n");
  input["maker-1"] = earlier + "\n" + line("maker-1", 0, "started") + "\n" + input["maker-1"];
  assert.throws(() => convertRun({ logs: input, summary }), REFUSED("APPENDED_LOGS"));
  const { run } = convertRun({ logs: input, summary, since: T0 - 1000 });
  assert.deepEqual(run.events.map((e) => e.t), convertRun({ logs: logs(), summary }).run.events.map((e) => e.t));
  assert.equal(run.events.find((e) => e.kind === "quote")!.market, "7");
});

test("only agents on the summary's roster appear, and the others are skipped like malformed lines", () => {
  const input = logs();
  const key = "sk" + "_live_" + "x".repeat(24); // built at runtime so no literal matches a real key format
  input["maker-1"] += "\n" + line(key, 36, "quote_posted", { marketId: "7", side: "NO", priceBps: 3000 }) + "\n" + line("stranger-9", 37, "open", { marketId: "7" });
  const { run, skippedLines } = convertRun({ logs: input, summary });
  assert.equal(skippedLines, 2);
  assert.doesNotMatch(JSON.stringify(run), /sk_live|stranger/);
  assert.deepEqual(run.events.map((e) => e.t), convertRun({ logs: logs(), summary }).run.events.map((e) => e.t));
  // An agent field that is not a usable name falls back to the file's name, which is checked the same way.
  const named = { "unlisted-file": line("not a name!", 36, "open", { marketId: "7" }), ...logs() };
  assert.equal(convertRun({ logs: named, summary }).skippedLines, 1);
});

test("the CLI warns when no --secret-env variable is set, takes --since, and refuses appended logs without output", async () => {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp/demo-capture-"));
  try {
    await mkdir(join(dir, "run", "logs"), { recursive: true });
    const input = logs();
    input["maker-1"] = line("maker-1", -7200, "started") + "\n" + line("maker-1", 0, "started") + "\n" + input["maker-1"];
    for (const [name, text] of Object.entries(input)) await writeFile(join(dir, "run", "logs", `${name}.jsonl`), text + "\n");
    await writeFile(join(dir, "run", "summary.json"), JSON.stringify(summary));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const name of ["BLINK_FLEET_MNEMONIC", "BLINK_FLEET_FUNDER_KEY", "BLINK_FLEET_RPC_URL"]) delete env[name];
    const script = resolve("video/scripts/demo-capture.ts");
    const out = join(dir, "out", "run.json");
    const refused = spawnSync(process.execPath, ["--import", "tsx", script, join(dir, "run"), "--out", out], { encoding: "utf8", env });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /APPENDED_LOGS/);
    await assert.rejects(readFile(out));
    const ok = spawnSync(process.execPath, ["--import", "tsx", script, join(dir, "run"), "--out", out, "--since", new Date(T0 - 1000).toISOString()], { encoding: "utf8", env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /warning: none of the --secret-env variables is set/);
    assert.match(ok.stdout, /9 steps/);
    const withSecret = spawnSync(process.execPath, ["--import", "tsx", script, join(dir, "run"), "--out", out, "--since", new Date(T0 - 1000).toISOString()], { encoding: "utf8", env: { ...env, BLINK_FLEET_MNEMONIC: "not-in-the-logs-0000" } });
    assert.equal(withSecret.status, 0, withSecret.stderr);
    assert.doesNotMatch(withSecret.stderr, /warning/);
    const badSince = spawnSync(process.execPath, ["--import", "tsx", script, join(dir, "run"), "--out", out, "--since", "yesterday-ish"], { encoding: "utf8", env });
    assert.equal(badSince.status, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
