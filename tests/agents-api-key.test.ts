import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { buildApi } from "../apps/api/src/server.ts";
import type { AgentContext } from "../examples/agents/src/lib/env.ts";
import { onboard } from "../examples/agents/src/lib/session.ts";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.ts";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.ts";
import { createIdentityService } from "../packages/application/src/identity.ts";
import type { ProtocolAccount } from "../packages/schemas/src/index.ts";
import { createTestDatabase } from "./helpers/database.ts";
import { testAccounts } from "./helpers/protocol-fixture.ts";
import { fakeProtocolReader } from "./helpers/protocol-reader.ts";
import { fakeSignatureVerifier } from "./helpers/signature-verifier.ts";

const account = testAccounts.maker;

test("an agent gets its key when the API could not check its signature for a whole round of tries", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const apiUrl = `http://127.0.0.1:${port}`;

  const t = await createTestDatabase();
  // The node refuses as many checks as the client tries on one challenge, then recovers.
  let checks = 0;
  const verifier = fakeSignatureVerifier();
  const flaky = {
    ...verifier,
    verifyMessage: (input: Parameters<typeof verifier.verifyMessage>[0]) => {
      verifier.setUnavailable(++checks <= 3);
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
  try {
    await t.setRole("blink_api");
    await api.listen({ port, host: "127.0.0.1" });
    const events: string[] = [];
    const state = { data: {} as { apiKeyId?: string }, save: async () => undefined };
    await onboard({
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
    } as unknown as AgentContext);
    assert.equal(checks, 4);
    assert.ok(state.data.apiKeyId);
    assert.deepEqual(events, ["api_key_issued"]);
  } finally {
    await api.close();
    await t.close();
  }
});
