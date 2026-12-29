import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { buildApi } from "../apps/api/src/server.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { onboard } from "../examples/agents/src/lib/session.ts";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.ts";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.ts";
import { createIdentityService } from "../packages/application/src/identity.ts";
import { BlinkApiError } from "../packages/client/src/index.ts";
import type { ProtocolAccount } from "../packages/schemas/src/index.ts";
import { createTestDatabase } from "./helpers/database.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { fakeProtocolReader } from "./helpers/protocol-reader.ts";
import { fakeSignatureVerifier } from "./helpers/signature-verifier.ts";

const account = testAccounts.maker;

/** Onboards an agent, all set on chain, against an API whose node fails the first `unavailable` signature checks. */
async function onboardWith(unavailable: number) {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const apiUrl = `http://127.0.0.1:${port}`;

  const t = await createTestDatabase();
  let checks = 0;
  const verifier = fakeSignatureVerifier();
  const flaky = {
    ...verifier,
    verifyMessage: (input: Parameters<typeof verifier.verifyMessage>[0]) => {
      verifier.setUnavailable(++checks <= unavailable);
      return verifier.verifyMessage(input);
    },
  };
  const registered = { address: account.address.toLowerCase(), registered: true, roles: {}, credit: {} };
  const api = buildApi({
    identity: createIdentityService(postgresIdentityStore(t.pool), identityCrypto, apiUrl, {
      verifier: flaky,
      reader: fakeProtocolReader({ accounts: [registered as ProtocolAccount] }),
    }),
  });
  api.log.level = "silent";
  const state = { data: {} as { apiKeyId?: string }, save: async () => undefined };
  const events: string[] = [];
  let waitedMs = 0;
  const ctx = {
    account,
    apiUrl,
    roles: [],
    state,
    deployment: {
      generation: { registry: "0x" + "cc".repeat(20) },
      shared: { busd: "0x" + "dd".repeat(20) },
      params: { registrationFee: "1", minRoleStake: "1" },
    },
    // On chain everything is in place already: funds and the registration.
    publicClient: {
      readContract: async ({ functionName }: { functionName: string }) => (functionName === "isRegistered" ? true : 10n),
    },
    log: Object.assign((event: string) => void events.push(event), { redact: () => undefined }),
  } as unknown as AgentContext;
  try {
    await t.setRole("blink_api");
    await api.listen({ port, host: "127.0.0.1" });
    const error = await onboard(ctx, { sleep: async (ms) => void (waitedMs += ms) }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    return { error, checks, waitedMs, events, keyId: state.data.apiKeyId };
  } finally {
    await api.close();
    await t.close();
  }
}

test("an agent gets its key when the API could not check its signature for a whole round of tries", async () => {
  const result = await onboardWith(3);
  assert.equal(result.error, undefined);
  assert.equal(result.checks, 4);
  assert.ok(result.keyId);
  assert.deepEqual(result.events, ["api_key_issued"]);
});

test("an agent whose signature is never checked stops after five rounds, and says why", async () => {
  const result = await onboardWith(Infinity);
  assert.ok(result.error instanceof BlinkApiError);
  assert.equal(result.error.body.code, "SIGNATURE_CHECK_UNAVAILABLE");
  assert.equal(result.checks, 15);
  assert.ok(result.waitedMs >= 15_000, `waited ${result.waitedMs} ms`);
  assert.equal(result.keyId, undefined);
});
