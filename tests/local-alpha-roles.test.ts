import assert from "node:assert/strict";
import { test } from "node:test";
import { ROLE, waitForIndexedRoles } from "../scripts/local-alpha.ts";

/**
 * The index shows an account registered before it shows the role that account joined next, and it
 * counts as fresh while it lags by up to 30 s. A harness that waits for the registration alone then
 * calls a role-gated route too early and gets 403 ROLE_REQUIRED.
 */
type Snapshot = {
  registered: boolean;
  stale?: boolean;
  roles?: readonly (keyof typeof ROLE)[];
};

/** A client whose successive reads show `snapshots` in order, the last one for every later read. */
function stubClient(snapshots: readonly Snapshot[]) {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    async getAccount(ref: { address: string }) {
      const shown = snapshots[Math.min(reads++, snapshots.length - 1)]!;
      return {
        address: ref.address,
        registered: shown.registered,
        index: { stale: shown.stale ?? false },
        roles: Object.fromEntries(
          (Object.keys(ROLE) as (keyof typeof ROLE)[]).map((name) => [
            name,
            { hasRole: shown.roles?.includes(name) ?? false },
          ]),
        ),
      };
    },
  };
}
const quickly = { timeoutMs: 2_000, everyMs: 1 };

test("does not return while the index shows the registration but not the joined role", async () => {
  const client = stubClient([
    { registered: true },
    { registered: true },
    { registered: true, roles: ["CREATOR"] },
  ]);
  await waitForIndexedRoles(client, "0xAbC", [ROLE.CREATOR], quickly);
  assert.equal(client.reads, 3);
});

test("waits for every role it was given, not only the first", async () => {
  const client = stubClient([
    { registered: true, roles: ["TAKER"] },
    { registered: true, roles: ["TAKER", "FORECASTER"] },
  ]);
  await waitForIndexedRoles(client, "0xabc", [ROLE.TAKER, ROLE.FORECASTER], quickly);
  assert.equal(client.reads, 2);
});

test("waits for a fresh index even when the role is already shown", async () => {
  const client = stubClient([
    { registered: true, stale: true, roles: ["MAKER"] },
    { registered: true, roles: ["MAKER"] },
  ]);
  await waitForIndexedRoles(client, "0xabc", [ROLE.MAKER], quickly);
  assert.equal(client.reads, 2);
});

test("with no role it still waits for the registration", async () => {
  const client = stubClient([{ registered: false }, { registered: true }]);
  await waitForIndexedRoles(client, "0xabc", [], quickly);
  assert.equal(client.reads, 2);
});

test("reads the account by its lowercase address", async () => {
  const seen: string[] = [];
  await waitForIndexedRoles(
    {
      getAccount: async (ref) => {
        seen.push(ref.address);
        return { ...(await stubClient([{ registered: true }]).getAccount(ref)) };
      },
    },
    "0xAbC",
    [],
    quickly,
  );
  assert.deepEqual(seen, ["0xabc"]);
});

test("a role the index never shows fails with a timeout that names it", async () => {
  const client = stubClient([{ registered: true }]);
  await assert.rejects(
    waitForIndexedRoles(client, "0xabc", [ROLE.CREATOR], { timeoutMs: 30, everyMs: 5 }),
    /ALPHA_TIMEOUT: indexed registration and roles CREATOR of 0xabc/,
  );
});
