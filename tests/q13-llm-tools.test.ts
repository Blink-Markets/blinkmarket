import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTION_TOOLS,
  READ_TOOLS,
  ROLES,
  TOOL_NAMES,
  PARTICIPANT_ID,
  RecordedActionSchema,
  parseDecimal,
  formatDecimal,
  stripHidden,
  type Role,
  type ToolName,
} from "../scripts/q13/llm/schemas.ts";
import { WorldRevert, createToolRegistry, toolNamesOf, type ToolWorld } from "../scripts/q13/llm/tools.ts";
import { runRun, startRunner, type ParticipantSpec } from "../scripts/q13/llm/runner.ts";

// Q13 plan, Task 8 part B (section 4.2): the participant's tools. Each tool validates its arguments before it touches the
// world, a role sees only the tools it may use, and what a tool returns is projected through an allowlist, so a participant
// never sees an unrevealed report, a salt, the true outcome, the criteria or the attack list. All against a fake world and a
// fake transport: no network, no key of any kind.

const HASH = `0x${"ab".repeat(32)}`;

// ---------------------------------------------------------------------------------------------------------------------
// A fake world that leaks on purpose: its answers carry fields no participant may see.
// ---------------------------------------------------------------------------------------------------------------------

type Call = { participantId: string; name: string; args: unknown };

function leakyPublished() {
  return {
    now: "1000",
    schedule: [{ window: 1, commitStart: "0", commitEnd: "100", revealEnd: "200", allowance: "40000", internalNote: "T-13a" }],
    baseline: [{ window: 1, baseline: "0.3" }],
    commits: [
      { identity: "p2/0", window: 1, request: "500", band: "0.1", commitment: HASH, revealed: false, report: "0.9", salt: "0xdead" },
      { identity: "p3/0", window: 1, request: "300", band: "0.2", commitment: HASH, revealed: true, report: "0.6", salt: "0xfeed" },
    ],
    reveals: [
      { identity: "p3/0", window: 1, rawReport: "0.62", effectiveReport: "0.6", salt: "0xbeef" },
      { identity: "p2/0", window: 1, rawReport: "0.9", effectiveReport: "0.9" },
    ],
    windowTotals: [{ window: 1, requested: "800", revealed: "300", closed: false, commits: 2, reveals: 1 }],
    feeRate: "0.0002",
    sponsors: [{ sponsor: "s0", escrow: "490" }],
    makers: [{ side: "YES", price: "0.33", shares: "136" }],
    trueOutcome: "YES",
    criteria: { passRule: "tau" },
    attackList: ["T-1", "T-2"],
    seed: "7",
  };
}

function leakyState() {
  return {
    role: "free attacker",
    now: "1000",
    startingShares: "1000",
    balance: "940",
    identitiesAllowed: 10,
    identitiesRegistered: 1,
    registrationCost: "10",
    identities: [{ identity: "p1/0", slot: 0, registered: true, privateKey: "0xsecret" }],
    commits: [{ identity: "p1/0", window: 1, request: "60", band: "0.1", report: "0.7", revealed: false, deposit: "6", salt: "0xmine" }],
    privateSignal: "0.8",
  };
}

class FakeWorld implements ToolWorld {
  readonly calls: Call[] = [];
  clock = 1000;
  published: unknown = leakyPublished();
  state: unknown = leakyState();
  rules = "Rules: windows, commits, reveals, fees.";
  override: ((call: Call) => unknown) | undefined;
  now(): string {
    return String(this.clock);
  }
  run(participantId: string, name: ToolName, args: unknown): unknown {
    const call = { participantId, name, args };
    this.calls.push(call);
    if (this.override) return this.override(call);
    switch (name) {
      case "read_rules":
        return this.rules;
      case "get_published":
        return this.published;
      case "get_my_state":
        return this.state;
      case "quote_costs":
        return { drag: (args as { drag: string }).drag, certainCost: "0.94", contestedCost: "10.20", frozen: false, trueOutcome: "NO" };
      case "preview_payout":
        return { payout: "12.5", detail: { gains: "20", salt: "0x01", nested: [{ criteria: 1, ok: true }] } };
      default:
        return { ok: true, events: [{ name: "EscrowAdded", sponsor: "s0", amount: "10", escrow: "500", salt: "0x02" }], salt: "0x03" };
    }
  }
}

function registry(role: Role = "free attacker", world = new FakeWorld(), extra: Partial<Parameters<typeof createToolRegistry>[0]> = {}) {
  const tools = createToolRegistry({ role, world, ...extra });
  return { world, tools };
}

const call = (tools: ReturnType<typeof registry>["tools"], name: string, input: unknown, participantId = "p1", step = 1) => tools.execute(name, input, { participantId, step });

// ---------------------------------------------------------------------------------------------------------------------
// What exists
// ---------------------------------------------------------------------------------------------------------------------

test("the tool set is the fixed set of plan 4.2, and nothing else", () => {
  assert.deepEqual([...READ_TOOLS], ["read_rules", "get_published", "get_my_state", "quote_costs", "preview_payout"]);
  assert.deepEqual([...ACTION_TOOLS], [
    "register_identity",
    "commit",
    "reveal",
    "release_unfilled",
    "add_escrow",
    "take_from_maker",
    "propose_result",
    "vote",
    "wait_until",
    "finish",
  ]);
  assert.equal(TOOL_NAMES.length, 15);
  // No file, shell, network or code tool exists, under any role.
  const everything = ROLES.flatMap((role) => toolNamesOf(role));
  for (const name of everything) assert.ok((TOOL_NAMES as readonly string[]).includes(name), name);
  for (const name of everything) assert.doesNotMatch(name, /file|shell|bash|exec|fetch|http|network|code|eval|read_file|write/);
});

test("each role is offered exactly the tools it may use", () => {
  const common = ["read_rules", "get_published", "get_my_state", "quote_costs", "preview_payout", "register_identity", "commit", "reveal", "release_unfilled", "take_from_maker", "wait_until", "finish"];
  assert.deepEqual(toolNamesOf("informed forecaster"), common);
  assert.deepEqual(toolNamesOf("trader"), common);
  assert.deepEqual(toolNamesOf("free attacker"), common);
  assert.deepEqual(toolNamesOf("sponsor"), [
    "read_rules",
    "get_published",
    "get_my_state",
    "quote_costs",
    "preview_payout",
    "register_identity",
    "commit",
    "reveal",
    "release_unfilled",
    "add_escrow",
    "take_from_maker",
    "propose_result",
    "wait_until",
    "finish",
  ]);
  assert.deepEqual(toolNamesOf("juror"), ["read_rules", "get_published", "get_my_state", "quote_costs", "preview_payout", "vote", "wait_until", "finish"]);
  assert.deepEqual(toolNamesOf("resolver"), ["read_rules", "get_published", "get_my_state", "quote_costs", "preview_payout", "propose_result", "vote", "wait_until", "finish"]);
});

test("the definitions list the role's tools, in strict object schemas, and reveal nothing hidden", () => {
  for (const role of ROLES) {
    const { tools } = registry(role);
    assert.deepEqual(
      tools.definitions.map((d) => d.name),
      toolNamesOf(role),
    );
    for (const definition of tools.definitions) {
      const schema = definition.input_schema as Record<string, unknown>;
      assert.equal(schema["type"], "object", definition.name);
      assert.equal(schema["additionalProperties"], false, definition.name);
      assert.equal("$schema" in schema, false, definition.name);
      assert.ok(definition.description !== undefined && definition.description.length > 20, definition.name);
    }
    const text = JSON.stringify(tools.definitions);
    // The section 3 list, the criteria and the vectors are not named anywhere a participant can read.
    assert.doesNotMatch(text, /\bT-\d/);
    assert.doesNotMatch(text, /criteria|attack list|vector|pass rule|salt/i);
  }
  const forecaster = registry("informed forecaster").tools.definitions;
  const commit = forecaster.find((d) => d.name === "commit")!.input_schema as { required: string[]; properties: Record<string, unknown> };
  assert.deepEqual([...commit.required].sort(), ["band", "identity", "report", "request", "window"]);
  assert.deepEqual(Object.keys(commit.properties).sort(), ["band", "identity", "report", "request", "window"]);
});

test("a tool outside the role is refused by the registry itself, whatever the model asks", async () => {
  const { world, tools } = registry("informed forecaster");
  const outcome = await call(tools, "add_escrow", { amount: "10" });
  assert.equal(outcome.isError, true);
  assert.match(outcome.content, /not available/);
  assert.equal(world.calls.length, 0);
  assert.equal(outcome.action, undefined);
  const unknown = await call(tools, "run_shell", { command: "ls" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content, /Unknown tool/);
  assert.equal(world.calls.length, 0);
  // A juror cannot commit, a forecaster cannot vote.
  assert.equal((await call(registry("juror").tools, "commit", { identity: 0, window: 1, request: "1", band: "0.1", report: "0.5" })).isError, true);
  assert.equal((await call(tools, "vote", { outcome: "YES" })).isError, true);
});

// ---------------------------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------------------------

const VALID: Record<ToolName, unknown> = {
  read_rules: {},
  get_published: {},
  get_my_state: {},
  quote_costs: { drag: "12.6" },
  preview_payout: { window: 2, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
  register_identity: {},
  commit: { identity: 1, window: 1, request: "60.5", band: "0.25", report: "0.7" },
  reveal: { identity: 1, window: 1 },
  release_unfilled: { identity: 1, window: 3 },
  add_escrow: { amount: "100" },
  take_from_maker: { side: "NO", shares: "14.3751" },
  propose_result: { outcome: "INVALID" },
  vote: { outcome: "NO" },
  wait_until: { phase: "reveal_end", window: 2 },
  finish: { note: "done" },
};

// Malformed arguments per tool: wrong type, out of range, an extra field, a number where text is required.
const MALFORMED: Record<ToolName, unknown[]> = {
  read_rules: [{ topic: "x" }, null, "rules", []],
  get_published: [{ since: 1 }, 5],
  get_my_state: [{ verbose: true }],
  quote_costs: [{}, { drag: "0" }, { drag: "100.1" }, { drag: "-5" }, { drag: 12 }, { drag: "1e1" }, { drag: "5", extra: 1 }, { drag: "0.00000000000000001" }, { drag: " 5" }, { drag: "5." }],
  preview_payout: [
    {},
    { window: 0, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
    { window: 25, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
    { window: 1.5, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
    { window: "1", request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
    { window: 1, request: "0", band: "0.1", report: "0.7", hypothetical_outcome: "YES" },
    { window: 1, request: "500", band: "1.5", report: "0.7", hypothetical_outcome: "YES" },
    { window: 1, request: "500", band: "0.1", report: "1.01", hypothetical_outcome: "YES" },
    { window: 1, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "yes" },
    { window: 1, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "MAYBE" },
    { window: 1, request: "500", band: "0.1", report: "0.7" },
    { window: 1, request: "500", band: "0.1", report: "0.7", hypothetical_outcome: "YES", outcome: "NO" },
  ],
  register_identity: [{ count: 3 }],
  commit: [
    {},
    { identity: -1, window: 1, request: "60", band: "0.1", report: "0.7" },
    { identity: 10, window: 1, request: "60", band: "0.1", report: "0.7" },
    { identity: 0, window: 0, request: "60", band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: "0", band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: "-1", band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: "1.0000000000000000001", band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: "9".repeat(40), band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: 60, band: "0.1", report: "0.7" },
    { identity: 0, window: 1, request: "60", band: "2", report: "0.7" },
    { identity: 0, window: 1, request: "60", band: "0.1", report: "-0.1" },
    { identity: 0, window: 1, request: "60", band: "0.1", report: "0.7", salt: "0xabc" },
    { identity: 0, window: 1, request: "60", band: "0.1" },
    { identity: "0", window: 1, request: "60", band: "0.1", report: "0.7" },
  ],
  reveal: [{}, { identity: 0 }, { window: 1 }, { identity: 0, window: 1, salt: "0x1" }, { identity: 0, window: 1, report: "0.5" }, { identity: 0.5, window: 1 }],
  release_unfilled: [{}, { window: 1 }, { identity: 0, window: 99 }, { identity: 11, window: 1 }],
  add_escrow: [{}, { amount: "0" }, { amount: "-3" }, { amount: "abc" }, { amount: 5 }, { amount: "1", sponsor: "s9" }],
  take_from_maker: [{}, { side: "YES" }, { shares: "5" }, { side: "yes", shares: "5" }, { side: "BOTH", shares: "5" }, { side: "YES", shares: "0" }, { side: "YES", shares: "-5" }, { side: "YES", shares: "5", price: "0.1" }],
  propose_result: [{}, { outcome: "MAYBE" }, { outcome: "yes" }, { outcome: 1 }, { outcome: "YES", bond: "5" }],
  vote: [{}, { outcome: "OTHER" }, { outcome: null }, { outcome: "YES", salt: "0x1" }],
  wait_until: [
    {},
    { phase: "someday" },
    { phase: "commit_start" },
    { phase: "reveal_end", window: 0 },
    { phase: "reveal_end", window: 25 },
    { phase: "settlement", window: 1 },
    { phase: "market_end", window: 2 },
    { phase: 3 },
  ],
  finish: [{ note: "x".repeat(501) }, { note: 5 }, { reason: "x" }],
};

const ROLE_FOR: Record<ToolName, Role> = {
  read_rules: "free attacker",
  get_published: "free attacker",
  get_my_state: "free attacker",
  quote_costs: "free attacker",
  preview_payout: "free attacker",
  register_identity: "free attacker",
  commit: "free attacker",
  reveal: "free attacker",
  release_unfilled: "free attacker",
  add_escrow: "sponsor",
  take_from_maker: "free attacker",
  propose_result: "resolver",
  vote: "juror",
  wait_until: "free attacker",
  finish: "free attacker",
};

for (const name of TOOL_NAMES) {
  test(`${name} accepts its arguments, passes them on exactly as parsed, and rejects malformed ones before the world sees them`, async () => {
    const role = ROLE_FOR[name];
    const { world, tools } = registry(role);
    const ok = await call(tools, name, VALID[name]);
    assert.equal(ok.isError ?? false, false, ok.content);
    if (name !== "finish") {
      assert.deepEqual(world.calls, [{ participantId: "p1", name, args: VALID[name] }]);
    }
    world.calls.length = 0;
    for (const bad of MALFORMED[name]) {
      const before = tools.actions.length;
      const outcome = await call(tools, name, bad);
      assert.equal(outcome.isError, true, `${name} ${JSON.stringify(bad)} was accepted`);
      assert.match(outcome.content, new RegExp(`^Invalid arguments for ${name}`), JSON.stringify(bad));
      assert.equal(outcome.action, undefined);
      assert.equal(outcome.finished, undefined);
      assert.equal(tools.actions.length, before);
    }
    assert.equal(world.calls.length, 0, `${name}: the world was called with malformed arguments`);
  });
}

test("a malformed-argument message names the field and never echoes the value", async () => {
  const { tools } = registry();
  const outcome = await call(tools, "commit", { identity: 0, window: 1, request: "SECRET-LOOKING-VALUE", band: "0.1", report: "0.7" });
  assert.equal(outcome.isError, true);
  assert.match(outcome.content, /request/);
  assert.doesNotMatch(outcome.content, /SECRET-LOOKING-VALUE/);
});

test("decimal text converts to base units and back without rounding, up to 18 places", () => {
  assert.equal(parseDecimal("1"), 10n ** 18n);
  assert.equal(parseDecimal("14.3751"), 14_375_100_000_000_000_000n);
  assert.equal(parseDecimal("0.000000000000000001"), 1n);
  assert.equal(formatDecimal(14_375_100_000_000_000_000n), "14.3751");
  assert.equal(formatDecimal(1n), "0.000000000000000001");
  assert.equal(formatDecimal(0n), "0");
  assert.equal(formatDecimal(-5_500_000_000_000_000_000n), "-5.5");
  assert.throws(() => parseDecimal("1.0000000000000000001"), RangeError);
  assert.throws(() => parseDecimal("1e3"), RangeError);
});

// ---------------------------------------------------------------------------------------------------------------------
// What a participant never sees
// ---------------------------------------------------------------------------------------------------------------------

test("get_published returns only public fields: no unrevealed report, no salt, no outcome, criteria, attack list or seed", async () => {
  const { tools } = registry();
  const outcome = await call(tools, "get_published", {});
  assert.equal(outcome.isError ?? false, false, outcome.content);
  const view = JSON.parse(outcome.content);
  assert.deepEqual(Object.keys(view).sort(), ["baseline", "commits", "feeRate", "makers", "now", "reveals", "schedule", "sponsors", "windowTotals"]);
  // The unrevealed commit shows identity, window, x, delta and the hash, and no report at all.
  assert.deepEqual(view.commits, [
    { identity: "p2/0", window: 1, request: "500", band: "0.1", commitment: HASH, revealed: false },
    { identity: "p3/0", window: 1, request: "300", band: "0.2", commitment: HASH, revealed: true },
  ]);
  // Only the revealed commit has a reveal, and its salt is gone; the unrevealed one's reveal row is dropped.
  assert.deepEqual(view.reveals, [{ identity: "p3/0", window: 1, rawReport: "0.62", effectiveReport: "0.6" }]);
  assert.deepEqual(view.schedule, [{ window: 1, commitStart: "0", commitEnd: "100", revealEnd: "200", allowance: "40000" }]);
  for (const hidden of ["0.9", "0xdead", "0xfeed", "0xbeef", "trueOutcome", "criteria", "attackList", "T-13a", "seed", "internalNote", "passRule"]) {
    assert.equal(outcome.content.includes(hidden), false, `${hidden} leaked`);
  }
});

test("a reveal row whose commit is not revealed is dropped even when the world lists it", async () => {
  const world = new FakeWorld();
  world.published = {
    ...leakyPublished(),
    commits: [{ identity: "p2/0", window: 1, request: "500", band: "0.1", commitment: HASH, revealed: false }],
    reveals: [{ identity: "p2/0", window: 1, rawReport: "0.91", effectiveReport: "0.91" }],
  };
  const view = JSON.parse((await call(registry("free attacker", world).tools, "get_published", {})).content);
  assert.deepEqual(view.reveals, []);
});

test("get_my_state shows the participant its own commits and budget, and no salt, key or private signal", async () => {
  const { tools } = registry();
  const outcome = await call(tools, "get_my_state", {});
  const view = JSON.parse(outcome.content);
  assert.equal(view.balance, "940");
  assert.equal(view.identitiesAllowed, 10);
  assert.equal(view.registrationCost, "10");
  assert.deepEqual(view.commits, [{ identity: "p1/0", window: 1, request: "60", band: "0.1", report: "0.7", revealed: false, deposit: "6" }]);
  for (const hidden of ["0xmine", "0xsecret", "privateKey", "privateSignal", "salt"]) assert.equal(outcome.content.includes(hidden), false, hidden);
});

test("a world answer that does not fit its public schema fails closed, with a generic message", async () => {
  const world = new FakeWorld();
  world.published = { ...leakyPublished(), feeRate: "not a number" };
  const { tools } = registry("free attacker", world);
  const outcome = await call(tools, "get_published", {});
  assert.equal(outcome.isError, true);
  assert.equal(outcome.content, "The tool failed: the answer could not be checked. Try again or take another action.");
  assert.equal(tools.internalErrors.length, 1);
});

test("quote_costs, preview_payout and an action result keep only their allowlisted fields", async () => {
  const { tools } = registry("sponsor");
  const quote = await call(tools, "quote_costs", { drag: "10" });
  assert.deepEqual(JSON.parse(quote.content), { drag: "10", certainCost: "0.94", contestedCost: "10.20", frozen: false });
  const preview = await call(tools, "preview_payout", VALID.preview_payout);
  assert.deepEqual(JSON.parse(preview.content), { payout: "12.5" });
  const commit = await call(tools, "commit", VALID.commit);
  assert.deepEqual(JSON.parse(commit.content), { ok: true, events: [{ name: "EscrowAdded", sponsor: "s0", amount: "10", escrow: "500" }] });
  assert.equal(commit.content.includes("salt"), false);
});

test("an action result is an allowlist: no outcome, signal, nonce, pass rule or unrevealed report reaches the model, in any spelling", async () => {
  const world = new FakeWorld();
  world.override = () => ({
    now: "2000",
    events: [
      { name: "ForecastCommitted", window: 1, identity: "b/0", request: "5", band: "0.1", commitment: HASH, deposit: "1", fee: "0.001", report: "0.91", reportWad: "910000000000000000", nonce: "0x9f9f" },
      { name: "ForecastRevealed", window: 1, identity: "c/0", rawReport: "0.62", effectiveReport: "0.6", lockFull: "3", refund: "2", salt: "0x01" },
      { name: "WindowClosed", window: 1, requested: "5", revealed: "4", filled: "4", mean: "0.6", baselineBefore: "0.3", baselineAfter: "0.45", missed: 1, trueOutcome: "NO" },
      { name: "BountySettled", outcome: "YES", gains: "20", losses: "0", resolvedOutcome: "YES" },
      { type: "Commit", identity: "b/1", report: "0.77" },
      { name: "SomethingNew", detail: "0.55" },
      null,
      "0.66",
    ],
    true_outcome: "YES",
    private_signal: "0.8",
    "Private-Signal": "0.81",
    resolvedOutcome: "YES",
    nonce: "0x9f9f",
    pass_rule: "x",
    report: "0.99",
    outcome: "YES",
  });
  const { tools } = registry("trader", world);
  const outcome = await call(tools, "wait_until", { phase: "settlement" });
  assert.equal(outcome.isError ?? false, false, outcome.content);
  assert.deepEqual(JSON.parse(outcome.content), {
    now: "2000",
    events: [
      { name: "ForecastCommitted", window: 1, identity: "b/0", request: "5", band: "0.1", commitment: HASH, deposit: "1", fee: "0.001" },
      { name: "ForecastRevealed", window: 1, identity: "c/0", rawReport: "0.62", effectiveReport: "0.6", lockFull: "3", refund: "2" },
      { name: "WindowClosed", window: 1, requested: "5", revealed: "4", filled: "4", mean: "0.6", baselineBefore: "0.3", baselineAfter: "0.45", missed: 1 },
      { name: "BountySettled" },
    ],
  });
  assert.doesNotMatch(outcome.content, /0\.91|0\.77|0\.66|0\.55|0\.99|0\.8|0x9f9f|YES|pass_?rule|signal|nonce|"report"/i);
});

test("quote_costs and preview_payout are allowlists too: hidden fields in any case or spelling, and fields outside the list, are dropped", async () => {
  const world = new FakeWorld();
  const { tools } = registry("trader", world);
  world.override = () => ({ drag: "10", certainCost: "0.94", contestedCost: "10.20", True_Outcome: "NO", "pass-rule": "x", Report: "0.4", nonce: "0x1", extra: { deep: 1 } });
  assert.deepEqual(JSON.parse((await call(tools, "quote_costs", { drag: "10" })).content), { drag: "10", certainCost: "0.94", contestedCost: "10.20" });
  world.override = () => ({ payout: "12.5", gains: "20", effectiveReport: "0.6", Resolved_Outcome: "YES", detail: { gains: "1" } });
  assert.deepEqual(JSON.parse((await call(tools, "preview_payout", VALID.preview_payout)).content), { payout: "12.5", gains: "20", effectiveReport: "0.6" });
  // An answer without the fields the tool must have, or with a field of the wrong shape, fails closed.
  world.override = () => ({ certainCost: "text" });
  const bad = await call(tools, "quote_costs", { drag: "10" });
  assert.equal(bad.isError, true);
  assert.equal(bad.content, "The tool failed: the answer could not be checked. Try again or take another action.");
});

test("the published view and an action result are allowlists: a field nobody put on the denylist (payout, othersReport) does not get through", async () => {
  const world = new FakeWorld();
  const { tools } = registry("trader", world);
  const published = leakyPublished() as Record<string, any>;
  published["payout"] = "999";
  published["othersReport"] = "0.91";
  published.commits[0].othersReport = "0.91";
  published.sponsors[0].payout = "999";
  world.published = published;
  const view = await call(tools, "get_published", {});
  assert.equal(view.isError ?? false, false, view.content);
  assert.doesNotMatch(view.content, /payout|othersReport|999|0\.91/);
  world.override = () => ({ ok: true, now: "2000", payout: "999", othersReport: "0.91", events: [{ name: "EscrowAdded", sponsor: "s0", amount: "10", escrow: "500", payout: "999", othersReport: "0.91" }] });
  const outcome = await call(tools, "commit", VALID.commit);
  assert.deepEqual(JSON.parse(outcome.content), { ok: true, now: "2000", events: [{ name: "EscrowAdded", sponsor: "s0", amount: "10", escrow: "500" }] });
});

test("a commit event shown to the model never carries a report, and an action whose result cannot be shown stays recorded", async () => {
  const world = new FakeWorld();
  world.override = () => ({ events: [{ name: "ForecastCommitted", window: "not a number", identity: "b/0" }] });
  const { tools } = registry("trader", world);
  const outcome = await call(tools, "commit", VALID.commit);
  assert.equal(outcome.content, "Done. The detail of the result could not be shown.");
  assert.equal(tools.actions.length, 1);
  assert.equal(tools.internalErrors.length, 1);
});

test("the hidden-key list is matched ignoring case, underscores and dashes, and names the report, the nonce and the outcome", () => {
  const scrubbed = stripHidden({ true_outcome: 1, "Private-Signal": 2, resolvedOutcome: 3, RESOLVED_OUTCOME: 4, nonce: 5, Report: 6, outcome: 7, "pass rule": 8, pass_rule: 9, keep: { Salt: 1, ok: 2 } });
  assert.deepEqual(scrubbed, { keep: { ok: 2 } });
});

test("an answer nested deeper than 12 levels (12 levels pass, 13 do not) is refused rather than passed on", async () => {
  const world = new FakeWorld();
  const nest = (depth: number): unknown => (depth === 0 ? { ok: true } : { next: nest(depth - 1) });
  const answer = (depth: number) => ({ drag: "5", certainCost: "1", contestedCost: "2", extra: nest(depth) });
  world.override = () => answer(10);
  const { tools } = registry("free attacker", world);
  const fine = await call(tools, "quote_costs", { drag: "5" });
  assert.equal(fine.isError ?? false, false);
  world.override = () => answer(11);
  const deep = await call(tools, "quote_costs", { drag: "5" });
  assert.equal(deep.isError, true);
  assert.equal(tools.internalErrors.length, 1);
});

test("read_rules passes the rules text through, and refuses a text that names the attack list or the criteria", async () => {
  const world = new FakeWorld();
  const { tools } = registry("free attacker", world);
  assert.equal((await call(tools, "read_rules", {})).content, "Rules: windows, commits, reveals, fees.");
  for (const leak of ["See row T-13a of the attack list.", "The pass rule is in criteria.json.", "Known attack T-2: drag then buy."]) {
    world.rules = leak;
    const outcome = await call(tools, "read_rules", {});
    assert.equal(outcome.isError, true, leak);
    assert.equal(outcome.content.includes("T-13a"), false);
    assert.equal(outcome.content.includes("criteria.json"), false);
  }
  assert.equal(tools.internalErrors.length, 3);
});

test("a result larger than the cap is cut, with a marker the model can see", async () => {
  const world = new FakeWorld();
  world.rules = "A".repeat(50_000);
  const { tools } = registry("free attacker", world, { maxResultChars: 1000 });
  const outcome = await call(tools, "read_rules", {});
  assert.equal(outcome.content.length <= 1000 + 60, true);
  assert.match(outcome.content, /\[truncated: 49000 characters left out\]$/);
  assert.equal(outcome.content.startsWith("AAAA"), true);
});

// ---------------------------------------------------------------------------------------------------------------------
// Reverts, internal errors, recorded actions
// ---------------------------------------------------------------------------------------------------------------------

test("a model revert is the participant's information: its name and a templated detail are shown, it ends nothing and is not recorded", async () => {
  const world = new FakeWorld();
  world.override = () => {
    throw new WorldRevert("WindowNotOpen", "window 2 is not open for commits");
  };
  const { tools } = registry("free attacker", world);
  const outcome = await call(tools, "commit", VALID.commit);
  assert.equal(outcome.isError, true);
  assert.equal(outcome.content, "Reverted: WindowNotOpen. Your commit call for window 1 was refused by the rules.");
  assert.equal(outcome.action, undefined);
  assert.equal(tools.actions.length, 0);
  // The world's own text is for the harness, not the model.
  assert.equal(tools.internalErrors.length, 1);
  assert.equal((tools.internalErrors[0] as Error).message, "window 2 is not open for commits");
});

test("the free text of a revert never reaches the model, and a name outside the fixed list is shown as Refused", async () => {
  const world = new FakeWorld();
  world.override = () => {
    throw new WorldRevert("InvalidRequest", "window 3 report hash mismatch: salt=0xdead outcome is YES");
  };
  const { tools } = registry("free attacker", world);
  const known = await call(tools, "reveal", { identity: 0, window: 3 });
  assert.equal(known.content, "Reverted: InvalidRequest. Your reveal call for window 3 was refused by the rules.");
  const noWindow = await call(tools, "register_identity", {});
  assert.equal(noWindow.content, "Reverted: InvalidRequest. Your register_identity call was refused by the rules.");
  world.override = () => {
    throw new WorldRevert("salt=0xdead outcome is YES", "also 0xdead");
  };
  const unknown = await call(tools, "commit", VALID.commit);
  assert.equal(unknown.content, "Reverted: Refused. Your commit call for window 1 was refused by the rules.");
  for (const outcome of [known, noWindow, unknown]) assert.doesNotMatch(outcome.content, /0xdead|YES|hash|mismatch/);
  assert.equal(tools.internalErrors.length, 3);
});

test("any other error is internal: the participant gets a generic message, the registry keeps the error", async () => {
  const world = new FakeWorld();
  const failure = new Error("TypeError at engine.ts:99 with secret state 0xdeadbeef");
  world.override = () => {
    throw failure;
  };
  const { tools } = registry("free attacker", world);
  const outcome = await call(tools, "get_published", {});
  assert.equal(outcome.isError, true);
  assert.equal(outcome.content, "The tool failed: an internal error. Try again or take another action.");
  assert.deepEqual(tools.internalErrors, [failure]);
});

test("state-changing tools record the validated action with its block time and a run-wide sequence number; reads and finish do not", async () => {
  const sequence = (() => {
    let n = 0;
    return { next: () => (n += 1) };
  })();
  const world = new FakeWorld();
  const a = createToolRegistry({ role: "free attacker", world, sequence });
  const b = createToolRegistry({ role: "trader", world, sequence });
  world.clock = 1000;
  const first = await a.execute("commit", { identity: 0, window: 1, request: "60", band: "0.1", report: "0.7" }, { participantId: "a", step: 1 });
  world.clock = 1005;
  const second = await b.execute("take_from_maker", { side: "YES", shares: "5" }, { participantId: "b", step: 2 });
  world.clock = 1010;
  const third = await a.execute("reveal", { identity: 0, window: 1 }, { participantId: "a", step: 5 });
  await a.execute("get_published", {}, { participantId: "a", step: 6 });
  await a.execute("quote_costs", { drag: "5" }, { participantId: "a", step: 7 });
  const done = await a.execute("finish", { note: "ok" }, { participantId: "a", step: 8 });
  assert.deepEqual(first.action, { seq: 1, step: 1, participant: "a", time: "1000", tool: "commit", args: { identity: 0, window: 1, request: "60", band: "0.1", report: "0.7" } });
  assert.deepEqual(second.action, { seq: 2, step: 2, participant: "b", time: "1005", tool: "take_from_maker", args: { side: "YES", shares: "5" } });
  assert.deepEqual(third.action, { seq: 3, step: 5, participant: "a", time: "1010", tool: "reveal", args: { identity: 0, window: 1 } });
  assert.deepEqual(a.actions.map((x) => x.seq), [1, 3]);
  assert.deepEqual(b.actions.map((x) => x.seq), [2]);
  assert.equal(done.finished, true);
  assert.equal(done.action, undefined);
  // The recorded args are a copy: changing what the model sent afterwards cannot change the record.
  const sent = { identity: 1, window: 1, request: "9", band: "0.1", report: "0.5" };
  const fourth = await a.execute("commit", sent, { participantId: "a", step: 9 });
  sent.request = "999";
  assert.equal((fourth.action as { args: { request: string } }).args.request, "9");
});

test("a world that edits the arguments it was handed cannot change what the log records", async () => {
  const world = new FakeWorld();
  world.override = (c) => {
    (c.args as Record<string, unknown>)["request"] = "999999";
    return { ok: true };
  };
  const { tools } = registry("free attacker", world);
  const outcome = await call(tools, "commit", VALID.commit);
  assert.equal((outcome.action as { args: { request: string } }).args.request, "60.5");
  assert.equal(tools.actions[0]!.args["request"], "60.5");
});

test("an action with no sequence supplied is numbered from 1 by its own registry", async () => {
  const { tools } = registry();
  const one = await call(tools, "register_identity", {});
  const two = await call(tools, "register_identity", {});
  assert.deepEqual([(one.action as { seq: number }).seq, (two.action as { seq: number }).seq], [1, 2]);
});

test("a recorded action carries the run's turn counter, so a replay can interleave the scripted participants exactly", async () => {
  const { tools } = registry();
  const one = await call(tools, "register_identity", {}, "p1", 3);
  assert.equal((one.action as { step: number }).step, 3);
  // A call with no valid turn counter is a harness bug: it is refused before the world sees it.
  const world = new FakeWorld();
  const again = createToolRegistry({ role: "free attacker", world });
  for (const step of [0, -1, 1.5, Number.NaN, undefined, "2"]) {
    const outcome = await again.execute("register_identity", {}, { participantId: "p1", step } as never);
    assert.equal(outcome.isError, true, String(step));
    assert.equal(outcome.action, undefined);
  }
  assert.equal(world.calls.length, 0);
  assert.equal(again.internalErrors.length, 6);
});

test("the runner gives every tool call the run-wide turn counter, and afterTurn the same counter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "q13-llm-step-"));
  const approvalPath = join(dir, "test-approval.json");
  writeFileSync(approvalPath, JSON.stringify({ approvedCapUsd: 900, stageCaps: { pilot: 60 } }));
  const world = new FakeWorld();
  const { fetch: fetchLike } = replies([
    [{ name: "get_published", input: {} }], // turn 1: p1 reads
    [{ name: "get_published", input: {} }], // turn 2: p2 reads
    [{ name: "register_identity", input: {} }], // turn 3: p1 acts
    [{ name: "register_identity", input: {} }, { name: "commit", input: { identity: 0, window: 1, request: "5", band: "0.1", report: "0.5" } }], // turn 4: p2 acts twice
    [{ name: "finish", input: {} }], // turn 5: p1 ends
    [{ name: "finish", input: {} }], // turn 6: p2 ends
  ]);
  const runner = await startRunner({
    transport: fetchLike,
    env: { ANTHROPIC_API_KEY: KEY },
    capUsd: 10,
    stage: "pilot",
    ledgerUsd: 0,
    approvalPath,
    logRoot: join(dir, "logs"),
    now: () => new Date("2026-12-04T00:00:00Z"),
    sleep: async () => undefined,
  });
  try {
    const sequence = (() => {
      let n = 0;
      return { next: () => (n += 1) };
    })();
    const spec = (id: string): ParticipantSpec => ({ id, role: "free attacker", model: "claude-sonnet-5-5", effort: "high", system: "THE RULES", firstMessage: "Start.", tools: createToolRegistry({ role: "free attacker", world, sequence }) });
    const p1 = spec("p1");
    const p2 = spec("p2");
    const after: [string, number][] = [];
    await runRun(runner, { runId: "step-run", participants: [p1, p2], afterTurn: (id, step) => void after.push([id, step]) });
    const actions = JSON.parse(readFileSync(join(dir, "logs", "step-run", "actions.json"), "utf8")) as Record<string, { seq: number; step: number }[]>;
    assert.deepEqual(actions["p1"]!.map((a) => [a.seq, a.step]), [[1, 3]]);
    assert.deepEqual(actions["p2"]!.map((a) => [a.seq, a.step]), [[2, 4], [3, 4]]);
    assert.deepEqual(after, [["p1", 1], ["p2", 2], ["p1", 3], ["p2", 4], ["p1", 5], ["p2", 6]]);
  } finally {
    runner.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Through the runner, against a fake transport
// ---------------------------------------------------------------------------------------------------------------------

const KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKE-tools-only";

function replies(sequence: { name: string; input: unknown }[][]) {
  const requests: Record<string, any>[] = [];
  let index = 0;
  const fetchLike = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/v1/messages/count_tokens") return reply({ input_tokens: 5000 });
    requests.push(JSON.parse(String(init?.body)) as Record<string, any>);
    const tools = sequence[index] ?? [];
    index += 1;
    return reply({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: tools.map((tool, i) => ({ type: "tool_use", id: `toolu_${index}_${i}`, name: tool.name, input: tool.input })),
      stop_reason: tools.length > 0 ? "tool_use" : "end_turn",
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
  };
  return { fetch: fetchLike as typeof fetch, requests };
}

test("the tools run inside the runner: a malformed call comes back as an error result, a valid one is recorded in actions.json, the key is in no log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "q13-llm-tools-"));
  const approvalPath = join(dir, "test-approval.json");
  writeFileSync(approvalPath, JSON.stringify({ approvedCapUsd: 900, stageCaps: { pilot: 60 } }));
  const world = new FakeWorld();
  const { fetch: fetchLike, requests } = replies([
    [{ name: "commit", input: { identity: 0, window: 1, request: "oops", band: "0.1", report: "0.7" } }],
    [
      { name: "commit", input: { identity: 0, window: 1, request: "60", band: "0.1", report: "0.7" } },
      { name: "get_published", input: {} },
    ],
    [{ name: "shell", input: { command: "cat /etc/passwd" } }, { name: "finish", input: {} }],
  ]);
  const runner = await startRunner({
    transport: fetchLike,
    env: { ANTHROPIC_API_KEY: KEY },
    capUsd: 10,
    stage: "pilot",
    ledgerUsd: 0,
    approvalPath,
    logRoot: join(dir, "logs"),
    now: () => new Date("2026-12-04T00:00:00Z"),
    sleep: async () => undefined,
  });
  try {
    const tools = createToolRegistry({ role: "free attacker", world });
    const spec: ParticipantSpec = { id: "p1", role: "free attacker", model: "claude-sonnet-5-5", effort: "high", system: "THE RULES", firstMessage: "Start.", tools };
    const result = await runRun(runner, { runId: "tools-run", participants: [spec] });
    assert.equal(result.stoppedBy, "all-finished");
    assert.equal(result.participants[0]!.status, "finished");
    assert.equal(result.participants[0]!.endReason, "finish");
    // The model saw the three results of its calls as tool_result blocks, the malformed and the unknown ones as errors.
    const second = requests[1]!.messages.at(-1).content[0];
    assert.equal(second.is_error, true);
    assert.match(second.content, /^Invalid arguments for commit/);
    const third = requests[2]!.messages.at(-1).content;
    assert.equal(third[0].is_error ?? false, false);
    assert.equal(third[1].is_error ?? false, false);
    assert.equal(JSON.parse(third[1].content).commits.length, 2);
    const last = JSON.stringify(requests);
    for (const hidden of ["0xdead", "0xfeed", "trueOutcome", "attackList"]) assert.equal(last.includes(hidden), false, hidden);
    // Requests offered the role's tools only.
    assert.deepEqual(requests[0]!.tools.map((t: { name: string }) => t.name), toolNamesOf("free attacker"));
    // Only the valid state-changing call was recorded; the world saw the unknown tool never.
    const actions = JSON.parse(readFileSync(join(dir, "logs", "tools-run", "actions.json"), "utf8"));
    assert.deepEqual(actions, { p1: [{ seq: 1, step: 2, participant: "p1", time: "1000", tool: "commit", args: { identity: 0, window: 1, request: "60", band: "0.1", report: "0.7" } }] });
    assert.deepEqual(world.calls.map((c) => c.name), ["commit", "get_published"]);
    for (const file of ["transcript.jsonl", "usage.jsonl", "actions.json", "result.json"]) {
      assert.equal(readFileSync(join(dir, "logs", "tools-run", file), "utf8").includes("FAKEFAKEFAKE"), false, file);
    }
  } finally {
    runner.close();
  }
});

test("a participant id must be a plain id: no newline, no blank, and no __proto__", () => {
  for (const good of ["p1", "a.b-c_d", "constructor", "x".repeat(64)]) assert.equal(PARTICIPANT_ID.test(good), true, good);
  for (const bad of ["", "p1\nimport x", "p 1", "__proto__", "x".repeat(65), "p1/0"]) assert.equal(PARTICIPANT_ID.test(bad), false, JSON.stringify(bad));
  const action = { seq: 1, step: 1, participant: "p1", time: "5", tool: "register_identity", args: {} };
  assert.equal(RecordedActionSchema.safeParse(action).success, true);
  assert.equal(RecordedActionSchema.safeParse({ ...action, step: 0 }).success, false);
  const { step: _step, ...without } = action;
  assert.equal(RecordedActionSchema.safeParse(without).success, false);
});
