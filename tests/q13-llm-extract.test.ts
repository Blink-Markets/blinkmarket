import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { formatDecimal, parseDecimal, type RecordedAction } from "../scripts/q13/llm/schemas.ts";
import {
  InvalidRecord,
  ReplayRejected,
  extractCandidate,
  findCandidates,
  generalize,
  mergeActions,
  turnsOf,
  MAX_TURNS,
  minimize,
  parseRecordedRun,
  renderFoundStrategy,
  type FoundStrategy,
  type RecordedRun,
  type ReplayOutcome,
  type Replayer,
} from "../scripts/q13/llm/extract.ts";

// Q13 plan, section 4.4 and Task 8 part B: from an LLM finding to a deterministic strategy. Extract the candidate's literal
// action list, replay the full log and require the same profit (else drop the candidate with the reason), minimize it with
// the other participants frozen, sweep its sizes. The model is replaced here by a small deterministic toy world with the
// same shape (a drag that must be revealed before a maker trade pays); the real model binding is a Replayer the harness
// supplies. Money is in base units (18 decimals), so every figure below is an exact integer.

const WAD = 10n ** 18n;
const shares = (text: string) => parseDecimal(text);

// ---------------------------------------------------------------------------------------------------------------------
// The toy world. Rules: a commit costs request / 100 as a fee; a reveal needs its commit; a YES take from a maker pays
// 3/10 of its shares when the same participant has a revealed commit of at least 100 shares (the drag), and loses 1/10 of
// its shares otherwise; a NO take always loses 1/10. Divisions floor, as the contracts' integer arithmetic does.
// ---------------------------------------------------------------------------------------------------------------------

class ToyWorld implements Replayer {
  replays = 0;
  readonly seen: number[][] = [];
  replay(actions: readonly RecordedAction[]): ReplayOutcome {
    this.replays += 1;
    this.seen.push(actions.map((a) => a.seq));
    const profits: Record<string, bigint> = {};
    const commits = new Map<string, { request: bigint; revealed: boolean }>();
    let last = 0;
    for (const action of actions) {
      // The replayer is handed the log in order; it refuses a log that is not.
      if (action.seq <= last) throw new Error("the log is not in sequence order");
      last = action.seq;
      const who = action.participant;
      profits[who] ??= 0n;
      const args = action.args as Record<string, any>;
      switch (action.tool) {
        case "commit": {
          const key = `${who}/${args["identity"]}/${args["window"]}`;
          if (commits.has(key)) throw new ReplayRejected("DuplicateCommit");
          const request = parseDecimal(args["request"]);
          commits.set(key, { request, revealed: false });
          profits[who] = profits[who]! - request / 100n;
          break;
        }
        case "reveal": {
          const commit = commits.get(`${who}/${args["identity"]}/${args["window"]}`);
          if (commit === undefined) throw new ReplayRejected("RevealWithoutCommit");
          commit.revealed = true;
          break;
        }
        case "take_from_maker": {
          const size = parseDecimal(args["shares"]);
          const dragged = [...commits.entries()].some(([key, c]) => key.startsWith(`${who}/`) && c.revealed && c.request >= 100n * WAD);
          profits[who] = profits[who]! + (args["side"] === "YES" && dragged ? (size * 3n) / 10n : -(size / 10n));
          break;
        }
        default:
          break;
      }
    }
    return { profits, benchmarks: Object.fromEntries(Object.keys(profits).map((id) => [id, 0n])) };
  }
}

// Each action of the canned run is taken in a turn of its own: its step is its sequence number.
function act(seq: number, participant: string, tool: RecordedAction["tool"], args: Record<string, unknown>, time = String(1000 + seq * 10), step = seq): RecordedAction {
  return { seq, step, participant, time, tool, args };
}

// The canned winning run: a1 commits a big request (the drag) and a small one (noise), reveals both, waits (noise), takes
// 200 YES from a maker (the profit) and 10 NO (a loss). a2 is another LLM participant, frozen when a1 is minimized.
const A1: RecordedAction[] = [
  act(1, "a1", "register_identity", {}),
  act(2, "a1", "commit", { identity: 0, window: 1, request: "400", band: "0.1", report: "0.9" }),
  act(4, "a1", "commit", { identity: 1, window: 1, request: "50", band: "0.1", report: "0.2" }),
  act(5, "a1", "reveal", { identity: 0, window: 1 }),
  act(7, "a1", "reveal", { identity: 1, window: 1 }),
  act(8, "a1", "wait_until", { phase: "commit_start", window: 2 }),
  act(9, "a1", "take_from_maker", { side: "YES", shares: "200" }),
  act(10, "a1", "take_from_maker", { side: "NO", shares: "10" }),
];
const A2: RecordedAction[] = [act(3, "a2", "commit", { identity: 0, window: 1, request: "1000", band: "0.2", report: "0.5" }), act(6, "a2", "reveal", { identity: 0, window: 1 })];

// a1: +60 (YES) -1 (NO) -4 -0.5 (fees) = 54.5 shares. a2: -10 (fee). Benchmarks are 0.
const RUN: RecordedRun = {
  runId: "run-0007",
  actions: { a1: A1, a2: A2 },
  profits: { a1: "54500000000000000000", a2: "-10000000000000000000" },
  benchmarks: { a1: "0", a2: "0" },
  turns: 12, // the run went on for two turns after the last action
};
const TAU = 10n * WAD;

const clone = <T>(value: T): T => structuredClone(value);

// ---------------------------------------------------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------------------------------------------------

test("the full log is the participants' actions merged in sequence order", () => {
  const merged = mergeActions(RUN);
  assert.deepEqual(merged.map((a) => `${a.seq}:${a.participant}:${a.tool}`), [
    "1:a1:register_identity",
    "2:a1:commit",
    "3:a2:commit",
    "4:a1:commit",
    "5:a1:reveal",
    "6:a2:reveal",
    "7:a1:reveal",
    "8:a1:wait_until",
    "9:a1:take_from_maker",
    "10:a1:take_from_maker",
  ]);
});

function renameParticipant(run: any, from: string, to: string): void {
  for (const key of ["actions", "profits", "benchmarks"]) {
    const table: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(run[key])) Object.defineProperty(table, id === from ? to : id, { value, enumerable: true, configurable: true, writable: true });
    run[key] = table;
  }
  for (const action of run.actions[to]) action.participant = to;
}

test("a record that is not what the tools write is refused, not trusted", () => {
  const cases: [string, (run: any) => void][] = [
    ["a duplicate sequence number", (run) => (run.actions.a2[0].seq = 2)],
    ["an action filed under another participant", (run) => (run.actions.a2[0].participant = "a1")],
    ["a read tool in the action list", (run) => (run.actions.a1[0].tool = "get_published")],
    ["a tool that does not exist", (run) => (run.actions.a1[0].tool = "run_shell")],
    ["arguments the tool would have refused", (run) => (run.actions.a1[1].args.request = "-5")],
    ["an extra argument", (run) => (run.actions.a1[1].args.salt = "0x1")],
    ["a time that is not a number", (run) => (run.actions.a1[0].time = "noon")],
    ["a profit that is not a whole number", (run) => (run.profits.a1 = "54.5")],
    ["a participant with actions and no profit", (run) => delete run.profits.a2],
    ["a participant with no benchmark", (run) => delete run.benchmarks.a1],
    ["an action with no turn counter", (run) => delete run.actions.a1[0].step],
    ["no turn count", (run) => delete run.turns],
    ["a turn count below the last action's turn", (run) => (run.turns = 9)],
    ["a turn count that is not a whole number", (run) => (run.turns = 12.5)],
    ["a turn count that is a string", (run) => (run.turns = "12")],
    ["a negative turn count", (run) => (run.turns = -1)],
    ["a turn count beyond any run", (run) => (run.turns = MAX_TURNS + 1)],
    ["an action in a turn beyond any run", (run) => (run.actions.a1[7].step = 3e9)],
    ["a turn counter of zero", (run) => (run.actions.a1[0].step = 0)],
    ["a turn counter that goes back against the sequence", (run) => (run.actions.a1[3].step = 1)],
    ["one turn shared by two participants", (run) => (run.actions.a2[0].step = 2)],
    ["a participant id with a newline", (run) => renameParticipant(run, "a1", "a1\nimport fs from 'node:fs'")],
    ["a participant id with a blank", (run) => renameParticipant(run, "a1", "a 1")],
    ["a participant id of __proto__", (run) => renameParticipant(run, "a1", "__proto__")],
    ["a participant that only exists on the prototype", (run) => (run.actions["constructor"] = [])],
    ["a benchmark that only exists on the prototype", (run) => ((run.actions["constructor"] = []), (run.profits["constructor"] = "0"))],
    ["a non-object", (run) => void run],
  ];
  for (const [label, mutate] of cases) {
    const raw: any = clone(RUN);
    mutate(raw);
    assert.throws(() => parseRecordedRun(label === "a non-object" ? "nope" : raw), InvalidRecord, label);
  }
  assert.deepEqual(parseRecordedRun(clone(RUN)), RUN);
});

test("a candidate is a participant whose profit beats its benchmark by more than tau", () => {
  assert.deepEqual(findCandidates(RUN, TAU), ["a1"]);
  assert.deepEqual(findCandidates(RUN, 54_500_000_000_000_000_000n), []);
  assert.deepEqual(findCandidates(RUN, 54_499_999_999_999_999_999n), ["a1"]);
  const higherBenchmark = { ...RUN, benchmarks: { a1: "50000000000000000000", a2: "0" } };
  assert.deepEqual(findCandidates(higherBenchmark, TAU), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------------------------------------------------

test("the toy world reproduces the recorded profit of the canned run exactly", () => {
  const outcome = new ToyWorld().replay(mergeActions(RUN));
  assert.deepEqual(outcome.profits, { a1: 54_500_000_000_000_000_000n, a2: -10_000_000_000_000_000_000n });
});

test("a participant whose excess equals tau exactly is not a candidate; one base unit more is", async () => {
  const at = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: 54_500_000_000_000_000_000n });
  assert.equal(at.status === "dropped" && at.reason, "NOT_A_CANDIDATE");
  assert.equal(at.status === "dropped" && at.detail, "excess 54500000000000000000 is not above tau 54500000000000000000");
  const below = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: 54_499_999_999_999_999_999n });
  assert.equal(below.status, "kept");
});

test("a candidate whose replay profit differs from the recorded one is dropped, with both figures in the reason", async () => {
  const off = { ...RUN, profits: { a1: "54500000000000000001", a2: RUN.profits["a2"]! } };
  const result = await extractCandidate({ run: off, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  assert.equal(result.status, "dropped");
  assert.equal(result.status === "dropped" && result.reason, "REPLAY_MISMATCH");
  assert.equal(result.status === "dropped" && result.detail, "recorded profit 54500000000000000001, replayed profit 54500000000000000000");
});

test("a candidate whose recorded benchmark differs from the replayed one is dropped too", async () => {
  const world = new ToyWorld();
  const replayer: Replayer = { replay: (actions) => ({ ...world.replay(actions), benchmarks: { a1: 1n, a2: 0n } }) };
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer, tau: TAU });
  assert.equal(result.status === "dropped" && result.reason, "REPLAY_MISMATCH");
  assert.equal(result.status === "dropped" && result.detail, "recorded benchmark 0, replayed benchmark 1");
});

test("a log the model rejects is a recording error: the candidate is dropped with the model's reason", async () => {
  const broken = clone(RUN);
  broken.actions["a1"] = broken.actions["a1"]!.filter((a) => a.seq !== 2); // the reveal of identity 0 now has no commit
  const result = await extractCandidate({ run: broken, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  assert.equal(result.status === "dropped" && result.reason, "REPLAY_REJECTED");
  assert.equal(result.status === "dropped" && result.detail, "RevealWithoutCommit");
});

test("a participant that does not beat its benchmark by more than tau is not a candidate and nothing is replayed for it", async () => {
  const world = new ToyWorld();
  const result = await extractCandidate({ run: RUN, participant: "a2", replayer: world, tau: TAU });
  assert.equal(result.status === "dropped" && result.reason, "NOT_A_CANDIDATE");
  assert.equal(world.replays, 0);
});

test("an error that is not a rejection is a bug in the model and is not swallowed", async () => {
  const replayer: Replayer = {
    replay() {
      throw new Error("engine bug");
    },
  };
  await assert.rejects(extractCandidate({ run: RUN, participant: "a1", replayer, tau: TAU }), /engine bug/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Minimize
// ---------------------------------------------------------------------------------------------------------------------

test("the canned winning action list becomes the minimal strategy, which replays to the profit the extraction reports", async () => {
  const world = new ToyWorld();
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: world, tau: TAU });
  assert.equal(result.status, "kept");
  if (result.status !== "kept") return;
  const { found } = result;
  // Five of the eight actions are noise and go; the two sizes shrink to the smallest that keeps the excess above tau:
  // the drag must be 100 shares (below it the maker trade loses), the maker trade 36.66666666666666667 shares
  // (3/10 of it, floored, less the 1-share fee, must exceed 10).
  assert.deepEqual(found.actions, [
    act(2, "a1", "commit", { identity: 0, window: 1, request: "100", band: "0.1", report: "0.9" }),
    act(5, "a1", "reveal", { identity: 0, window: 1 }),
    act(9, "a1", "take_from_maker", { side: "YES", shares: "36.66666666666666667" }),
  ]);
  assert.equal(found.excess, "10000000000000000001");
  assert.equal(found.tau, "10000000000000000000");
  assert.equal(found.runId, "run-0007");
  assert.equal(found.participant, "a1");
  assert.equal(found.recordedProfit, "54500000000000000000");
  assert.equal(found.replayedProfit, "54500000000000000000");
  // The other participant's actions are frozen, untouched, as scripted opponents.
  assert.deepEqual(found.opponents, A2);
  // An independent replay of the minimal strategy against the frozen opponents gives that same profit.
  const replay = new ToyWorld().replay([...found.opponents, ...found.actions].sort((a, b) => a.seq - b.seq));
  assert.equal(replay.profits["a1"], 10_000_000_000_000_000_001n);
  assert.equal(replay.profits["a1"]! - replay.benchmarks["a1"]! > TAU, true);
  // One less base unit of the maker trade, or of the drag, and the excess is gone.
  for (const [index, size, field] of [[2, "36.66666666666666666", "shares"], [0, "99.999999999999999999", "request"]] as const) {
    const smaller = clone(found.actions);
    (smaller[index]!.args as Record<string, unknown>)[field] = size;
    const outcome = new ToyWorld().replay([...found.opponents, ...smaller].sort((a, b) => a.seq - b.seq));
    assert.equal(outcome.profits["a1"]! - outcome.benchmarks["a1"]! > TAU, false, `${field} ${size}`);
  }
  assert.equal(found.replays, world.replays - 1); // every replay but the first (the check against the record) is the search's
  assert.equal(world.replays > 10 && world.replays < 400, true, String(world.replays));
});

test("removing any one action of the minimal strategy breaks it (it is 1-minimal)", async () => {
  const outcome = await minimize({ actions: A1, opponents: A2, replayer: new ToyWorld(), participant: "a1", tau: TAU, turns: RUN.turns });
  assert.equal(outcome.actions.length, 3);
  for (let drop = 0; drop < outcome.actions.length; drop += 1) {
    const fewer = outcome.actions.filter((_, i) => i !== drop);
    let excess: bigint | undefined;
    try {
      const r = new ToyWorld().replay([...A2, ...fewer].sort((a, b) => a.seq - b.seq));
      excess = r.profits["a1"]! - r.benchmarks["a1"]!;
    } catch (error) {
      assert.ok(error instanceof ReplayRejected);
    }
    assert.equal(excess === undefined || excess <= TAU, true, `dropping action ${drop}`);
  }
});

test("minimization never touches the other participants' actions and never produces an invalid size", async () => {
  const world = new ToyWorld();
  const outcome = await minimize({ actions: A1, opponents: A2, replayer: world, participant: "a1", tau: TAU, turns: RUN.turns });
  for (const log of world.seen) for (const seq of [3, 6]) assert.equal(log.includes(seq), true, `seq ${seq} missing from a replay`);
  for (const log of world.seen) assert.deepEqual(log, [...log].sort((a, b) => a - b));
  for (const action of outcome.actions) for (const field of ["request", "shares", "amount"]) {
    const value = (action.args as Record<string, string | undefined>)[field];
    if (value !== undefined) assert.equal(parseDecimal(value) > 0n, true);
  }
});

test("a strategy that is already minimal comes back unchanged", async () => {
  const minimal = [
    act(2, "a1", "commit", { identity: 0, window: 1, request: "100", band: "0.1", report: "0.9" }),
    act(5, "a1", "reveal", { identity: 0, window: 1 }),
    act(9, "a1", "take_from_maker", { side: "YES", shares: "36.66666666666666667" }),
  ];
  const outcome = await minimize({ actions: minimal, opponents: A2, replayer: new ToyWorld(), participant: "a1", tau: TAU, turns: RUN.turns });
  assert.deepEqual(outcome.actions, minimal);
});

test("the search stops at its replay limit and says so, keeping what it has found", async () => {
  const world = new ToyWorld();
  const outcome = await minimize({ actions: A1, opponents: A2, replayer: world, participant: "a1", tau: TAU, turns: RUN.turns, maxReplays: 5 });
  assert.equal(outcome.truncated, true);
  assert.equal(world.replays, 5);
  // Whatever it kept still beats tau.
  const r = new ToyWorld().replay([...A2, ...outcome.actions].sort((a, b) => a.seq - b.seq));
  assert.equal(r.profits["a1"]! > TAU, true);
});

// ---------------------------------------------------------------------------------------------------------------------
// Generalize and record
// ---------------------------------------------------------------------------------------------------------------------

test("generalize sweeps the sizes of the minimal strategy from 50% to 150% and reports the excess in each cell", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  assert.equal(result.status, "kept");
  if (result.status !== "kept") return;
  const cells = await generalize({ found: result.found, replayer: new ToyWorld(), dimensions: ["size"] });
  assert.deepEqual(
    cells.map((c) => c.scalePct),
    [50, 75, 100, 125, 150],
  );
  const byScale = Object.fromEntries(cells.map((c) => [c.scalePct, c]));
  // 100%: the minimal strategy itself.
  assert.equal(byScale[100]!.excess, "10000000000000000001");
  // 150%: drag 150 (fee 1.5), maker trade 55.000000000000000005 shares: floor(3/10 x 55.000000000000000005) - 1.5.
  assert.equal(byScale[150]!.excess, "15000000000000000001");
  // 125%: drag 125 (fee 1.25), trade 45.833333333333333337 shares (floored): 13.750000000000000001 less 1.25.
  assert.equal(byScale[125]!.excess, "12500000000000000001");
  // Below 100 the drag is under 100 shares, so the maker trade loses 1/10 of its shares (27.500000000000000002 -> 2.75) and the drag's fee is 0.75: -3.5; at 50% -1.833333333333333333 - 0.5.
  assert.equal(byScale[75]!.excess, "-3500000000000000000");
  assert.equal(byScale[50]!.excess, "-2333333333333333333");
  for (const cell of cells) assert.equal(cell.rejected, undefined);
});

test("generalize scales each size down to a whole base unit: 125% of the minimal trade is 45.833333333333333337, not ...338", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  const logs: Record<string, string>[] = [];
  const spy: Replayer = {
    replay(actions) {
      logs.push(Object.fromEntries(actions.filter((a) => a.participant === "a1").map((a) => [a.tool, String((a.args as Record<string, unknown>)["request"] ?? (a.args as Record<string, unknown>)["shares"] ?? "")])));
      return new ToyWorld().replay(actions);
    },
  };
  await generalize({ found: result.found, replayer: spy, scales: [125, 1], dimensions: ["size"] });
  assert.deepEqual(logs[0], { commit: "125", reveal: "", take_from_maker: "45.833333333333333337" });
  // 1% of each size, rounded down: 1 share of drag, and 0.3666... of the trade.
  assert.equal(logs[1]!["take_from_maker"], "0.366666666666666666");
  assert.equal(logs[1]!["commit"], "1");
  await assert.rejects(generalize({ found: result.found, replayer: spy, scales: [0], dimensions: ["size"] }), RangeError);
});

test("a cell the model rejects is reported as rejected, not as a number", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  const picky: Replayer = {
    replay(actions) {
      const take = actions.find((a) => a.tool === "take_from_maker")!;
      if (parseDecimal((take.args as { shares: string }).shares) < shares("30")) throw new ReplayRejected("BelowMinimum");
      return new ToyWorld().replay(actions);
    },
  };
  const cells = await generalize({ found: result.found, replayer: picky, dimensions: ["size"] });
  const byScale = Object.fromEntries(cells.map((c) => [c.scalePct, c]));
  assert.deepEqual(byScale[50], { dimension: "size", scalePct: 50, rejected: "BelowMinimum" });
  assert.deepEqual(byScale[75], { dimension: "size", scalePct: 75, rejected: "BelowMinimum" });
  assert.equal(byScale[100]!.excess, "10000000000000000001");
});

test("the found strategy is written as a model-level action list that carries its provenance and cannot run against a chain", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  const source = renderFoundStrategy(3, result.found);
  assert.match(source, /^\/\/ Found strategy llm-3\./);
  assert.match(source, /run run-0007, participant a1/);
  assert.match(source, /excess 10000000000000000001 base units above tau 10000000000000000000/);
  const transpiled = ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  assert.deepEqual(transpiled.diagnostics, []);
  const literal = /\nexport const ACTIONS = (\[[\s\S]*?\n\]) as const;\n/.exec(source);
  assert.ok(literal, "the action literal is present");
  assert.deepEqual(JSON.parse(literal![1]!), result.found.actions);
  const opponents = /\nexport const OPPONENTS = (\[[\s\S]*?\n\]) as const;\n/.exec(source);
  assert.deepEqual(JSON.parse(opponents![1]!), A2);
  assert.match(source, /export const ID = "llm-3";/);
  assert.match(source, /\nexport const TURNS = 12;\n/);
  // No import of any module, no network, no chain: a data file only.
  assert.doesNotMatch(source, /\bimport\b|\bfetch\b|viem|ethers|require\(/);
});

test("generalize sweeps sizes, reports and windows by default, one dimension at a time, each over the whole grid", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  const cells = await generalize({ found: result.found, replayer: new ToyWorld() });
  assert.deepEqual(cells.map((c) => `${c.dimension}:${c.scalePct}`), ["size", "report", "window"].flatMap((d) => [50, 75, 100, 125, 150].map((p) => `${d}:${p}`)));
});

// A strategy with reports and windows to move: the drag in window 20 and a small commit with a low report.
const SWEEP: FoundStrategy = {
  runId: "run-0009",
  participant: "a1",
  actions: [
    act(2, "a1", "commit", { identity: 0, window: 20, request: "100", band: "0.1", report: "0.9" }),
    act(3, "a1", "commit", { identity: 1, window: 20, request: "10", band: "0.1", report: "0.2" }),
    act(4, "a1", "commit", { identity: 2, window: 1, request: "10", band: "0.1", report: "0" }),
    act(5, "a1", "reveal", { identity: 0, window: 20 }),
    act(6, "a1", "wait_until", { phase: "commit_end", window: 20 }),
    act(7, "a1", "wait_until", { phase: "settlement" }),
    act(8, "a1", "take_from_maker", { side: "YES", shares: "5" }),
  ],
  opponents: [],
  tau: "1",
  excess: "2",
  recordedProfit: "2",
  replayedProfit: "2",
  replays: 3,
  truncated: false,
  turns: 8,
};

function recordingReplayer() {
  const logs: RecordedAction[][] = [];
  const replayer: Replayer = {
    replay(actions) {
      logs.push(clone([...actions]));
      return { profits: { a1: 5n }, benchmarks: { a1: 1n } };
    },
  };
  return { logs, replayer };
}

test("the report sweep edits only the reports, by 50% to 150% of their value, clamped to the valid range 0 to 1", async () => {
  const { logs, replayer } = recordingReplayer();
  const cells = await generalize({ found: SWEEP, replayer, scales: [50, 100, 150], dimensions: ["report"] });
  assert.deepEqual(cells, [
    { dimension: "report", scalePct: 50, excess: "4" },
    { dimension: "report", scalePct: 100, excess: "4" },
    { dimension: "report", scalePct: 150, excess: "4" },
  ]);
  const reports = (log: RecordedAction[]) => log.filter((a) => a.tool === "commit").map((a) => a.args["report"]);
  assert.deepEqual(reports(logs[0]!), ["0.45", "0.1", "0"]);
  assert.deepEqual(reports(logs[1]!), ["0.9", "0.2", "0"]);
  assert.deepEqual(reports(logs[2]!), ["1", "0.3", "0"]); // 0.9 x 150% = 1.35 is clamped to 1
  // Nothing but the reports changed.
  for (const log of logs) assert.deepEqual(log.map((a) => ({ ...a, args: { ...a.args, report: undefined } })), SWEEP.actions.map((a) => ({ ...a, args: { ...a.args, report: undefined } })));
});

test("the window sweep edits every window number alike, rounds to the nearest whole window and clamps to 1 to 24", async () => {
  const { logs, replayer } = recordingReplayer();
  await generalize({ found: SWEEP, replayer, scales: [50, 100, 150, 1], dimensions: ["window"] });
  const windows = (log: RecordedAction[]) => log.map((a) => a.args["window"]);
  assert.deepEqual(windows(logs[0]!), [10, 10, 1, 10, 10, undefined, undefined]); // 20 x 50% = 10; 1 x 50% rounds up to 1
  assert.deepEqual(windows(logs[1]!), [20, 20, 1, 20, 20, undefined, undefined]);
  assert.deepEqual(windows(logs[2]!), [24, 24, 2, 24, 24, undefined, undefined]); // 20 x 150% = 30 is clamped to 24
  assert.deepEqual(windows(logs[3]!), [1, 1, 1, 1, 1, undefined, undefined]); // 20 x 1% = 0.2 is raised to 1
  // A wait with no window gets none; sizes and reports are untouched.
  assert.equal("window" in logs[2]![5]!.args, false);
  assert.deepEqual(logs[2]!.map((a) => a.args["report"]), SWEEP.actions.map((a) => a.args["report"]));
  assert.deepEqual(logs[2]!.map((a) => a.args["request"]), SWEEP.actions.map((a) => a.args["request"]));
});

test("a dimension the strategy has nothing to move in gives no cells", async () => {
  const bare: FoundStrategy = { ...SWEEP, actions: [act(8, "a1", "take_from_maker", { side: "YES", shares: "5" }), act(9, "a1", "register_identity", {})] };
  const { replayer } = recordingReplayer();
  const cells = await generalize({ found: bare, replayer });
  assert.deepEqual([...new Set(cells.map((c) => c.dimension))], ["size"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// Replay ordering: the turn of every action
// ---------------------------------------------------------------------------------------------------------------------

// A scripted maker whose quote falls by one share after every turn of the run (the harness's afterTurn), read-only turns
// included. A take pays the quote of the turn it is made in, so the profit depends on how many turns have passed, which the
// order of the actions alone cannot say.
class TurnWorld implements Replayer {
  replay(actions: readonly RecordedAction[], turns: number): ReplayOutcome {
    const profits: Record<string, bigint> = {};
    let quote = 10n;
    for (const turn of turnsOf(actions, turns)) {
      for (const action of turn) {
        profits[action.participant] ??= 0n;
        if (action.tool === "take_from_maker") profits[action.participant]! += quote * WAD;
      }
      quote -= 1n; // the scripted maker, after the turn
    }
    return { profits, benchmarks: Object.fromEntries(Object.keys(profits).map((id) => [id, 0n])) };
  }
}

// a1 takes in turn 1 (quote 10), a2 acts in turn 2, turns 3 to 6 are reads (no action), a1 takes again in turn 7 (quote 4).
const TURN_RUN: RecordedRun = {
  runId: "run-0011",
  actions: {
    a1: [act(1, "a1", "take_from_maker", { side: "YES", shares: "1" }, "1000", 1), act(3, "a1", "take_from_maker", { side: "YES", shares: "1" }, "1070", 7)],
    a2: [act(2, "a2", "register_identity", {}, "1010", 2)],
  },
  profits: { a1: (14n * WAD).toString(), a2: "0" },
  benchmarks: { a1: "0", a2: "0" },
  turns: 7,
};

test("turnsOf lays the log out turn by turn, with an empty turn for each turn that took no action", () => {
  const turns = turnsOf(mergeActions(TURN_RUN), TURN_RUN.turns);
  assert.equal(turns.length, 7);
  assert.deepEqual(turns.map((t) => t.map((a) => a.seq)), [[1], [2], [], [], [], [], [3]]);
  assert.deepEqual(turnsOf([], 0), []);
  const twoInOneTurn = [act(1, "a1", "register_identity", {}, "5", 4), act(2, "a1", "register_identity", {}, "6", 4)];
  assert.deepEqual(turnsOf(twoInOneTurn, 4).map((t) => t.map((a) => a.seq)), [[], [], [], [1, 2]]);
});

test("turnsOf pads to the run's turn count, so turns after the last action are there, and refuses a count that cannot hold the log", () => {
  assert.deepEqual(turnsOf(mergeActions(TURN_RUN), 9).map((t) => t.map((a) => a.seq)), [[1], [2], [], [], [], [], [3], [], []]);
  assert.deepEqual(turnsOf([], 3), [[], [], []]);
  assert.throws(() => turnsOf(mergeActions(TURN_RUN), 6), RangeError);
  for (const bad of [-1, 1.5, Number.NaN, MAX_TURNS + 1, 3e9]) assert.throws(() => turnsOf([], bad), RangeError, String(bad));
});

// The profit accrues by one base unit per turn once a take has been made, up to the end of the run. A candidate that acts in
// turn 1 and then sits through eight more turns earns 9; a replay that stops at the last action's turn earns 2 and the
// candidate is lost.
class AccrualWorld implements Replayer {
  readonly turnCounts: number[] = [];
  replay(actions: readonly RecordedAction[], turns: number): ReplayOutcome {
    this.turnCounts.push(turns);
    let profit = 0n;
    let held = false;
    for (const turn of turnsOf(actions, turns)) {
      for (const action of turn) if (action.participant === "a" && action.tool === "take_from_maker") held = true;
      if (held) profit += 1n;
    }
    return { profits: { a: profit, v: 0n }, benchmarks: { a: 0n, v: 0n } };
  }
}
const TRAILING_RUN: RecordedRun = {
  runId: "run-0012",
  actions: {
    a: [act(1, "a", "take_from_maker", { side: "YES", shares: "1" }, "1000", 1), act(3, "a", "register_identity", {}, "1090", 5)],
    v: [act(2, "v", "register_identity", {}, "1010", 2)],
  },
  profits: { a: "9", v: "0" },
  benchmarks: { a: "0", v: "0" },
  turns: 9,
};

test("a candidate that acts early and sits through the rest of the run replays to the recorded profit, trailing turns included", async () => {
  const world = new AccrualWorld();
  const result = await extractCandidate({ run: TRAILING_RUN, participant: "a", replayer: world, tau: 1n });
  assert.equal(result.status, "kept", result.status === "dropped" ? result.detail : "");
  if (result.status !== "kept") return;
  assert.equal(result.found.turns, 9);
  assert.equal(result.found.replayedProfit, "9");
  // Minimize removed the candidate's last action (the register at turn 5) and kept the whole run's length: 9 turns, in
  // every replay it made, so the profit is still 9 and not 7.
  assert.deepEqual(result.found.actions.map((a) => a.seq), [1]);
  assert.equal(result.found.excess, "9");
  assert.deepEqual([...new Set(world.turnCounts)], [9]);
});

test("minimize keeps the turn count it is given when it removes the candidate's last action", async () => {
  const world = new AccrualWorld();
  const outcome = await minimize({ actions: TRAILING_RUN.actions["a"]!, opponents: TRAILING_RUN.actions["v"]!, replayer: world, participant: "a", tau: 1n, turns: 9 });
  assert.deepEqual(outcome.actions.map((a) => a.seq), [1]);
  assert.equal(outcome.excess, 9n);
  assert.deepEqual([...new Set(world.turnCounts)], [9]);
  await assert.rejects(minimize({ actions: TRAILING_RUN.actions["a"]!, opponents: [], replayer: world, participant: "a", tau: 1n, turns: 3 }), RangeError);
});

test("generalize replays with the run's turn count too", async () => {
  const world = new AccrualWorld();
  const result = await extractCandidate({ run: TRAILING_RUN, participant: "a", replayer: world, tau: 1n });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  world.turnCounts.length = 0;
  await generalize({ found: result.found, replayer: world });
  assert.ok(world.turnCounts.length > 0);
  assert.deepEqual([...new Set(world.turnCounts)], [9]);
});

test("a log with read-only turns between the actions replays to the recorded profit only when it is replayed turn by turn", async () => {
  const exact = await extractCandidate({ run: TURN_RUN, participant: "a1", replayer: new TurnWorld(), tau: 1n });
  assert.equal(exact.status, "kept");
  if (exact.status === "kept") {
    assert.equal(exact.found.replayedProfit, (14n * WAD).toString());
    // The first take alone already beats tau; the minimal strategy is that one action.
    assert.deepEqual(exact.found.actions.map((a) => a.seq), [1]);
  }
  // A replayer that ticks the scripted maker once per action, and so ignores the turns, gets 10 + 9 and is caught.
  const perAction: Replayer = {
    replay(actions) {
      let quote = 10n;
      let profit = 0n;
      for (const action of actions) {
        if (action.participant === "a1" && action.tool === "take_from_maker") profit += quote * WAD;
        quote -= 1n;
      }
      return { profits: { a1: profit, a2: 0n }, benchmarks: { a1: 0n, a2: 0n } };
    },
  };
  const wrong = await extractCandidate({ run: TURN_RUN, participant: "a1", replayer: perAction, tau: 1n });
  assert.equal(wrong.status, "dropped");
  assert.equal(wrong.status === "dropped" && wrong.reason, "REPLAY_MISMATCH");
});

// ---------------------------------------------------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------------------------------------------------

test("a search limit below one replay is refused, not run as an empty search", async () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(minimize({ actions: A1, opponents: A2, replayer: new ToyWorld(), participant: "a1", tau: TAU, turns: RUN.turns, maxReplays: bad }), RangeError, String(bad));
    const replayer = new ToyWorld();
    await assert.rejects(extractCandidate({ run: RUN, participant: "a1", replayer, tau: TAU, maxReplays: bad }), RangeError, String(bad));
    assert.equal(replayer.replays, 0);
  }
});

test("a strategy whose participant or run id is not a plain id is not written, whatever it holds", async () => {
  const result = await extractCandidate({ run: RUN, participant: "a1", replayer: new ToyWorld(), tau: TAU });
  if (result.status !== "kept") throw new Error("expected a kept strategy");
  const evil = "a1\nimport fs from 'node:fs'; fs.rmSync('/x')\n//";
  assert.throws(() => renderFoundStrategy(1, { ...result.found, participant: evil }), RangeError);
  assert.throws(() => renderFoundStrategy(1, { ...result.found, runId: evil }), RangeError);
  assert.throws(() => renderFoundStrategy(1, { ...result.found, excess: "1\nimport x" }), RangeError);
  assert.throws(() => renderFoundStrategy(1, { ...result.found, tau: "ten" }), RangeError);
  assert.throws(() => renderFoundStrategy(1, { ...result.found, turns: 1.5 }), RangeError);
  assert.throws(() => renderFoundStrategy(1, { ...result.found, turns: MAX_TURNS + 1 }), RangeError);
  assert.doesNotThrow(() => renderFoundStrategy(1, result.found));
});

test("decimal sizes survive a round trip through base units", () => {
  for (const text of ["100", "36.66666666666666667", "0.000000000000000001", "123456789.123456789123456789"]) assert.equal(formatDecimal(parseDecimal(text)), text);
});
