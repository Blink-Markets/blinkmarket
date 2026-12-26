import assert from "node:assert/strict";
import { test } from "node:test";
import { receive, type ReaperState } from "../scripts/alpha/reaper-messages.ts";

// What the reaper of the local alpha (scripts/alpha/reaper.ts) accepts. Against a real server:
// tests/alpha/local-alpha.test.ts.

const suffix = "0123456789abcdef";
const plan = {
  adminUrl: "postgresql://admin@127.0.0.1:5432/postgres",
  database: "blink_alpha_" + suffix,
  roles: ["api", "indexer", "worker", "deploy"].map((role) => `alpha_${role}_${suffix}`),
  specDirectory: "/tmp/blink-alpha-specs-" + suffix,
  controlBackend: 4321,
};
const empty = (): ReaperState => ({ services: new Set(), done: false });
const send = (state: ReaperState, message: unknown) => receive(state, JSON.stringify(message));

test("the reaper takes the plan, follows the services that are up, and is disarmed by done", () => {
  const state = empty();
  for (const message of [plan, { started: 11 }, { started: 12 }, { exited: 11 }]) assert.ok(send(state, message));
  assert.deepEqual(state.plan, plan);
  assert.deepEqual([...state.services], [12], "a service that ended is no longer killed: its pid can be reused");
  assert.equal(state.done, false);
  assert.ok(send(state, "done"));
  assert.equal(state.done, true);
});

test("a message the reaper does not understand is refused and leaves the plan as it was", () => {
  const state = empty();
  assert.ok(send(state, plan));
  assert.ok(send(state, { started: 11 }));
  const another = { ...plan, database: "blink_alpha_" + "f".repeat(16) };
  // {} is what {started: undefined} becomes on the way.
  for (const message of [{}, { started: undefined }, { started: 0 }, { started: -11 }, { exited: "11" }, null, 7, "gone", another])
    assert.equal(send(state, message), false, JSON.stringify(message));
  assert.equal(receive(state, '{"started":'), false, "a line that was cut off");
  assert.deepEqual(state, { plan, services: new Set([11]), done: false });
});

test("only a plan with the names the platform generates and a server to connect to is accepted", () => {
  const wrong: Record<string, unknown>[] = [
    { database: undefined },
    { database: "postgres" },
    { database: 'blink_alpha_0123456789abcdef"; DROP DATABASE postgres; --' },
    { adminUrl: undefined },
    { adminUrl: "" },
    { adminUrl: "postgres" },
    { roles: undefined },
    { roles: ["postgres"] },
    { roles: ["alpha_api_" + "f".repeat(16)] },
    { specDirectory: "/tmp" },
    { specDirectory: "blink-alpha-specs-" + suffix },
    { controlBackend: undefined },
  ];
  for (const change of wrong) {
    const state = empty();
    assert.equal(send(state, { ...plan, ...change }), false, JSON.stringify(change));
    assert.equal(state.plan, undefined);
  }
});
