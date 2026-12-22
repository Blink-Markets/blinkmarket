import { test } from "node:test";
import assert from "node:assert/strict";
import { ROLE, forecastRoleIdOf } from "../packages/client/src/index.ts";
import { hasRole } from "../packages/domain/src/protocol-reducer.ts";
import { foldProtocolEvents, type ProtocolEvent } from "../packages/domain/src/protocol-reducer.ts";
import { RoleName, participantRolesOf, presets, roleNamesOf } from "../packages/schemas/src/index.ts";
import { UNIT_18, UNIT_6 } from "./helpers/units.ts";

// Stage 2b, Task 2 (next-generation spec O-55): one TRADER role under number 2, and number 3 retired. p2-alpha-1 keeps
// TAKER and FORECASTER. `roleNamesOf` is the one place that decides.

const P2 = "p2-alpha-1" as const;
const who = "0x" + "1".padStart(40, "0");
let logIndex = 0;
const registry = (name: string, args: ProtocolEvent["args"]): ProtocolEvent => ({
  contract: "REGISTRY", emitter: who, name, args: { account: who, ...args }, blockNumber: 1n, blockHash: "0x" + "1".repeat(64),
  blockTimestamp: 1000n, txHash: "0x" + "2".repeat(64), txIndex: 0, logIndex: logIndex++,
});
const joined = (role: number) => registry("RoleJoined", { role: String(role), amount: "5" });

test("the numbers keep their place: TRADER is 2, 3 is retired and the later roles do not move", () => {
  assert.deepEqual(roleNamesOf(), ["CREATOR", "MAKER", "TRADER", null, "PROPOSER", "CHALLENGER", "JUROR"]);
  assert.deepEqual(roleNamesOf("current"), roleNamesOf());
  assert.deepEqual(roleNamesOf(P2), ["CREATOR", "MAKER", "TAKER", "FORECASTER", "PROPOSER", "CHALLENGER", "JUROR"]);
  for (const rules of [P2, "current"] as const)
    for (const name of roleNamesOf(rules)) if (name !== null) assert.ok(RoleName.options.includes(name));
});

test("the role that trades and the role that forecasts are one, and two on p2-alpha-1", () => {
  assert.deepEqual(participantRolesOf(), { trade: "TRADER", forecast: "TRADER" });
  assert.deepEqual(participantRolesOf(P2), { trade: "TAKER", forecast: "FORECASTER" });
});

test("the SDK's numbers agree with the names of both generations", () => {
  for (const rules of [P2, "current"] as const)
    for (const [number, name] of roleNamesOf(rules).entries()) if (name !== null) assert.equal(ROLE[name], number, name);
  const pins = (abiHash: string) => ({ contracts: { BlinkResolution: { abiHash } } });
  assert.equal(forecastRoleIdOf(pins("0x" + "1".repeat(64))), ROLE.TRADER);
  assert.equal(forecastRoleIdOf(pins("0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e")), ROLE.FORECASTER);
});

test("one stake under number 2 gives the role that trades and forecasts", () => {
  const rules = { ...presets.baseSepolia, minRoleStake: "5" };
  const account = foldProtocolEvents([registry("Registered", { feePaid: "1" }), joined(2)], rules, UNIT_18).accounts.get(who)!;
  const { trade, forecast } = participantRolesOf();
  assert.equal(hasRole(account, trade, "5"), true);
  assert.equal(hasRole(account, forecast, "5"), true);
  assert.deepEqual(Object.keys(account.roles), ["CREATOR", "MAKER", "TRADER", "PROPOSER", "CHALLENGER", "JUROR"]);
  assert.deepEqual(Object.keys(account.credit), Object.keys(account.roles));
  assert.equal(hasRole(account, "TAKER", "5"), false, "a name of the other generation is never held");
});

test("an event with the retired number stops the fold", () => {
  assert.throws(() => foldProtocolEvents([joined(3)], presets.baseSepolia, UNIT_18), /invalid enum role/);
});

test("p2-alpha-1 still folds numbers 2 and 3 to TAKER and FORECASTER", () => {
  const rules = { ...presets.baseSepolia, resolutionRules: P2 };
  const account = foldProtocolEvents([joined(2), joined(3), joined(4)], rules, UNIT_6).accounts.get(who)!;
  assert.deepEqual(Object.keys(account.roles), ["CREATOR", "MAKER", "TAKER", "FORECASTER", "PROPOSER", "CHALLENGER", "JUROR"]);
  for (const role of ["TAKER", "FORECASTER", "PROPOSER"] as const) assert.equal(account.roles[role]?.active, true, role);
  assert.equal(hasRole(account, "TRADER", "5"), false);
});
