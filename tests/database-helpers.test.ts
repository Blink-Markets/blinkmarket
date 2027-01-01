import { test } from "node:test";
import assert from "node:assert/strict";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.js";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.js";
import { createIdentityService } from "../packages/application/src/identity.js";
import {
  bindWallet,
  createTestDatabase,
  inviteAgent,
} from "./helpers/database.js";

test("test database helpers: role switching, invited agents and direct wallet bindings", async () => {
  const t = await createTestDatabase();
  try {
    const identity = createIdentityService(
      postgresIdentityStore(t.pool),
      identityCrypto,
      "https://blink.example",
    );
    await assert.rejects(t.setRole("postgres"), /UNKNOWN_TEST_ROLE/);
    await t.setRole("blink_api");
    // Fixtures are written as the owner, and the test's role is restored afterwards.
    const agent = await inviteAgent(t, {
      name: "forecaster",
      scopes: ["forecast:write"],
    });
    assert.equal(
      (await t.db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u,
      "blink_api",
    );
    assert.equal(
      (await identity.authenticate("Bearer " + agent.apiKey, "forecast:write"))
        .agentId,
      agent.agentId,
    );
    await assert.rejects(
      identity.authenticate("Bearer " + agent.apiKey, "admin"),
      { status: 403 },
    );
    const address = "0x" + "ab".repeat(20);
    await bindWallet(t, agent.agentId, address);
    assert.equal(
      await postgresIdentityStore(t.pool).run((tx) => tx.wallet(agent.agentId)),
      address,
    );
    await t.setRole(null);
    assert.equal(
      (
        await t.db.query<{ u: string }>(
          "SELECT current_user = session_user AS u",
        )
      ).rows[0]!.u,
      true,
    );
  } finally {
    await t.close();
  }
});

test("a test database is isolated from every other, and has the clock it was asked for", async () => {
  const first = await createTestDatabase();
  const offset = "SET blink.test_clock_offset_seconds='7200'";
  const drift =
    "SELECT extract(epoch FROM blink.now() - clock_timestamp())::int AS s";
  try {
    await first.db.exec(`${offset}; CREATE TABLE public.leak(a int);
      INSERT INTO identity.operators(id,name) VALUES ('00000000-0000-4000-8000-000000000001','leak')`);
    for (const [clock, seconds] of [
      ["test", 7200],
      ["production", 0],
    ] as const) {
      const next = await createTestDatabase({ clock });
      try {
        const { rows } = await next.db.query(
          "SELECT to_regclass('public.leak') AS leak, (SELECT count(*)::int FROM identity.operators) AS operators, current_setting('blink.test_clock_offset_seconds', true) AS clock",
        );
        assert.deepEqual(rows, [{ leak: null, operators: 0, clock: null }]);
        await next.db.exec(offset);
        assert.deepEqual((await next.db.query(drift)).rows, [{ s: seconds }]);
      } finally {
        await next.close();
      }
    }
  } finally {
    await first.close();
  }
});

test("a database that a failed test left open does not keep the process from ending", async () => {
  const timers = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout")
      .length;
  const before = timers();
  const t = await createTestDatabase();
  try {
    await t.db.query("SELECT 1");
    assert.equal(timers(), before);
  } finally {
    await t.close();
  }
});
