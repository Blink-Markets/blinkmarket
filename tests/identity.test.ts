import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { privateKeyToAccount } from "viem/accounts";
import {
  migrate,
  migrationDirectory,
} from "../packages/adapters/src/migrations.js";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.js";
import {
  postgresIdentityStore,
  assertIdentityRuntimeRole,
} from "../packages/adapters/src/identity-store.js";
import { createBlinkClient } from "../packages/client/src/index.js";
import {
  createIdentityService,
  MAX_VERIFICATION_ATTEMPTS,
} from "../packages/application/src/identity.js";
import type { ProtocolAccount } from "../packages/schemas/src/index.js";
import { buildApi } from "../apps/api/src/server.js";
import { generateOpenApi } from "../packages/schemas/src/index.js";
import { apiConfig } from "../apps/api/src/config.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { fakeSignatureVerifier } from "./helpers/signature-verifier.js";

// Public, unfunded deterministic test keys. No external RPC is used.
const alice = privateKeyToAccount(`0x${"1".padStart(64, "0")}`);
const bob = privateKeyToAccount(`0x${"2".padStart(64, "0")}`);
// A fake ERC-1271 wallet: alice owns it, so her signature is accepted for this address.
const contractWallet = "0x00000000000000000000000000000000000c0de1";
const origin = "https://blink.example";
const challengePath = "/v1/auth/wallet-challenges";
const verifyPath = "/v1/auth/wallet-verifications";
const SELF_SERVE_SCOPES = [
  "forecast:write",
  "rfq:write",
  "content:write",
  "suggestion:claim",
];

const registered = (address: string) =>
  ({ address, registered: true, roles: {}, credit: {} }) as ProtocolAccount;

async function migratedDatabase(directory?: URL) {
  const db = new PGlite();
  const connection = {
    async query(sql: string, params?: unknown[]) {
      if (params) return db.query<Record<string, unknown>>(sql, params);
      const result = await db.exec(sql);
      return { rows: (result.at(-1)?.rows as Record<string, unknown>[]) ?? [] };
    },
  };
  await migrate(connection, directory);
  return { db, connection };
}

async function setup(
  options: {
    limits?: NonNullable<
      NonNullable<Parameters<typeof buildApi>[0]>["walletChallengeLimits"]
    >;
    verifyLimit?: NonNullable<
      Parameters<typeof buildApi>[0]
    >["walletVerificationLimit"];
  } = {},
) {
  const { db } = await migratedDatabase();
  // PGlite is one session, so emulate pool checkout serialization, not DB lock concurrency.
  let previous = Promise.resolve();
  const pool = {
    async connect() {
      const ready = previous;
      let release!: () => void;
      previous = new Promise<void>((resolve) => {
        release = resolve;
      });
      await ready;
      return {
        query: (sql: string, params?: unknown[]) => db.query(sql, params),
        release,
      };
    },
  } as unknown as Pool;
  await db.exec("SET ROLE blink_api");
  const reader = fakeProtocolReader({
    accounts: [
      registered(alice.address),
      registered(bob.address),
      registered(contractWallet),
    ],
  });
  const verifier = fakeSignatureVerifier({
    contractWallets: { [contractWallet]: alice.address },
  });
  // Every call that reaches the external signature check is counted.
  const calls = { verify: 0 };
  const countingVerifier = {
    verifyMessage(input: Parameters<typeof verifier.verifyMessage>[0]) {
      calls.verify++;
      return verifier.verifyMessage(input);
    },
    verifyTypedData: verifier.verifyTypedData,
  };
  const store = postgresIdentityStore(pool);
  const service = createIdentityService(store, identityCrypto, origin, {
    verifier: countingVerifier,
    reader,
  });
  const app = buildApi({
    identity: service,
    ...(options.limits ? { walletChallengeLimits: options.limits } : {}),
    ...(options.verifyLimit
      ? { walletVerificationLimit: options.verifyLimit }
      : {}),
  });
  app.log.level = "silent";
  const post = (path: string, body: unknown) =>
    app.inject({ method: "POST", url: path, payload: body as object });
  // `ip` is the client's address as the API sees it (no trusted proxy is configured here).
  const challenge = (
    address: string,
    action = "issue",
    keyId?: string,
    ip?: string,
  ) =>
    app.inject({
      method: "POST",
      url: challengePath,
      payload: { address, action, ...(keyId ? { keyId } : {}) },
      ...(ip ? { remoteAddress: ip } : {}),
    });
  type Signer = { signMessage(a: { message: string }): Promise<`0x${string}`> };
  // A challenge signed by `signer`: the payload a retry must send again, unchanged.
  async function payload(
    signer: Signer,
    address: string,
    action = "issue",
    keyId?: string,
  ) {
    const response = await challenge(address, action, keyId);
    assert.equal(response.statusCode, 201, response.body);
    const c = response.json();
    const signature = await signer.signMessage({ message: c.message });
    return { challengeId: c.challengeId as string, signature };
  }
  // One full proof: challenge, signature by `signer`, verification. Returns the verification.
  async function prove(
    signer: Signer,
    address: string,
    action = "issue",
    keyId?: string,
  ) {
    return post(verifyPath, await payload(signer, address, action, keyId));
  }
  const owner = async <T>(work: () => Promise<T>) => {
    await db.exec("RESET ROLE");
    try {
      return await work();
    } finally {
      await db.exec("SET ROLE blink_api");
    }
  };
  const count = async (table: string, where = "true") =>
    Number(
      (
        await owner(() =>
          db.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ${table} WHERE ${where}`,
          ),
        )
      ).rows[0]!.n,
    );
  return {
    db,
    reader,
    verifier,
    calls,
    store,
    service,
    app,
    post,
    challenge,
    payload,
    prove,
    owner,
    count,
    async close() {
      await app.close();
      await db.close();
    },
  };
}

test("challenge needs no key", async () => {
  const s = await setup();
  try {
    const response = await s.challenge(alice.address);
    assert.equal(response.statusCode, 201, response.body);
    const c = response.json();
    assert.match(
      c.message,
      /does not authorize trading, token approvals, or withdrawals/,
    );
    for (const line of [
      `Origin: ${origin}`,
      "Chain ID: 84532",
      `Address: ${alice.address.toLowerCase()}`,
      "Action: issue",
    ])
      assert.ok(c.message.includes(line), line);
    assert.ok(!c.message.includes("Key ID"));
    const ttl =
      new Date(c.expiresAt).getTime() -
      Date.parse(/Issued At: (.+)/.exec(c.message)![1]!);
    assert.equal(ttl, 300_000);
    // A revoke challenge names the key; issue and revoke each refuse the other's shape.
    const keyId = "11111111-1111-4111-8111-111111111111";
    const revoke = await s.challenge(alice.address, "revoke", keyId);
    assert.equal(revoke.statusCode, 201, revoke.body);
    assert.ok(revoke.json().message.includes(`Key ID: ${keyId}`));
    assert.equal((await s.challenge(alice.address, "revoke")).statusCode, 400);
    assert.equal(
      (await s.challenge(alice.address, "issue", keyId)).statusCode,
      400,
    );
    assert.equal(
      (
        await s.post(challengePath, {
          address: alice.address,
          action: "issue",
          chainId: 1,
        })
      ).statusCode,
      400,
    );
    // Nothing exists yet for a wallet that only asked for a challenge.
    assert.equal(await s.count("identity.api_keys"), 0);
    assert.equal(await s.count("identity.agents"), 0);
  } finally {
    await s.close();
  }
});

test("issue requires on-chain registration", async () => {
  const s = await setup();
  try {
    s.reader.set({ accounts: [] });
    const response = await s.prove(alice, alice.address);
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, "NOT_REGISTERED");
    assert.equal(await s.count("identity.api_keys"), 0);
    assert.equal(await s.count("identity.agents"), 0);
    // A known but unregistered account is refused the same way.
    s.reader.set({
      accounts: [{ ...registered(alice.address), registered: false }],
    });
    assert.equal(
      (await s.prove(alice, alice.address)).json().code,
      "NOT_REGISTERED",
    );
    assert.equal(await s.count("identity.api_keys"), 0);
  } finally {
    await s.close();
  }
});

test("issue refuses when index is stale", async () => {
  const s = await setup();
  try {
    // The same refused payload is retried each time, never a fresh proof.
    const retry = await s.payload(alice, alice.address);
    s.reader.set({
      health: { headBlock: 10, indexedBlock: 1, lagSeconds: 99, stale: true },
    });
    const stale = await s.post(verifyPath, retry);
    assert.equal(stale.statusCode, 503);
    assert.equal(stale.json().code, "INDEX_STALE");
    // A reader that cannot answer is treated as a stale index, never as "registered".
    s.reader.set({ health: undefined as never });
    const broken = await s.post(verifyPath, retry);
    assert.equal(broken.statusCode, 503);
    assert.equal(broken.json().code, "INDEX_STALE");
    assert.equal(await s.count("identity.api_keys"), 0);
    // The challenge was not consumed by the refusals, so a healthy index still serves it.
    s.reader.set({
      health: { headBlock: 10, indexedBlock: 10, lagSeconds: 0, stale: false },
    });
    assert.equal((await s.post(verifyPath, retry)).statusCode, 200);
    assert.equal(await s.count("identity.api_keys"), 1);
  } finally {
    await s.close();
  }
});

test("challenge is single use", async () => {
  const s = await setup();
  try {
    const c = (await s.challenge(alice.address)).json();
    const signature = await alice.signMessage({ message: c.message });
    const payload = { challengeId: c.challengeId, signature };
    assert.equal((await s.post(verifyPath, payload)).statusCode, 200);
    const again = await s.post(verifyPath, payload);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().code, "WALLET_CHALLENGE_USED");
    assert.equal(await s.count("identity.api_keys"), 1);
    assert.equal(
      (
        await s.post(verifyPath, {
          challengeId: "22222222-2222-4222-8222-222222222222",
          signature,
        })
      ).statusCode,
      404,
    );
  } finally {
    await s.close();
  }
});

test("expired challenge rejected", async () => {
  const s = await setup();
  try {
    const c = (await s.challenge(alice.address)).json();
    const signature = await alice.signMessage({ message: c.message });
    await s.owner(() =>
      s.db.query(
        "UPDATE identity.wallet_challenges SET issued_at=issued_at-interval '6 minutes',expires_at=expires_at-interval '6 minutes' WHERE id=$1",
        [c.challengeId],
      ),
    );
    const response = await s.post(verifyPath, {
      challengeId: c.challengeId,
      signature,
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "WALLET_CHALLENGE_EXPIRED");
    assert.equal(await s.count("identity.api_keys"), 0);
  } finally {
    await s.close();
  }
});

test("signature from another address rejected", async () => {
  const s = await setup();
  try {
    const c = (await s.challenge(alice.address)).json();
    const bad = await bob.signMessage({ message: c.message });
    const invalid = await s.post(verifyPath, {
      challengeId: c.challengeId,
      signature: bad,
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, "INVALID_WALLET_SIGNATURE");
    // A signature over a different origin does not satisfy the stored message.
    const wrongDomain = await alice.signMessage({
      message: c.message.replace(origin, "https://evil.example"),
    });
    assert.equal(
      (
        await s.post(verifyPath, {
          challengeId: c.challengeId,
          signature: wrongDomain,
        })
      ).json().code,
      "INVALID_WALLET_SIGNATURE",
    );
    // A challenge issued under another origin is refused outright.
    const otherOrigin = createIdentityService(
      s.store,
      identityCrypto,
      "https://other.example",
      { verifier: s.verifier, reader: s.reader },
    );
    await assert.rejects(
      otherOrigin.mutate("/v1/auth/wallet-verifications", {
        body: {
          challengeId: c.challengeId,
          signature: await alice.signMessage({ message: c.message }),
        },
        requestId: "test",
        clientIp: "127.0.0.1",
      }),
      { status: 400, code: "INVALID_WALLET_SIGNATURE" },
    );
    assert.equal(await s.count("identity.api_keys"), 0);
    assert.equal(await s.count("identity.wallet_bindings"), 0);
  } finally {
    await s.close();
  }
});

test("contract wallet proof accepted", async () => {
  const s = await setup();
  try {
    const response = await s.prove(alice, contractWallet);
    assert.equal(response.statusCode, 200, response.body);
    const { apiKey } = response.json();
    const principal = await s.service.authenticate("Bearer " + apiKey);
    assert.equal(principal.address, contractWallet);
    assert.equal(await s.count("identity.api_keys"), 1);
    // The owner's signature is not accepted for a wallet owned by someone else.
    const refused = await s.prove(bob, contractWallet);
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.json().code, "INVALID_WALLET_SIGNATURE");
    assert.equal(await s.count("identity.api_keys"), 1);
  } finally {
    await s.close();
  }
});

test("signature check outage fails closed", async () => {
  const s = await setup();
  try {
    const retry = await s.payload(alice, alice.address);
    s.verifier.setUnavailable(true);
    const response = await s.post(verifyPath, retry);
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, "SIGNATURE_CHECK_UNAVAILABLE");
    assert.equal(response.json().retryable, true);
    assert.equal(await s.count("identity.api_keys"), 0);
    assert.equal(await s.count("identity.agents"), 0);
    // The same challenge works once the chain answers again.
    s.verifier.setUnavailable(false);
    assert.equal((await s.post(verifyPath, retry)).statusCode, 200);
    assert.equal(await s.count("identity.api_keys"), 1);
  } finally {
    await s.close();
  }
});

test("issued key carries the four scopes, hides its secret and expires or revokes", async () => {
  const s = await setup();
  try {
    const response = await s.prove(alice, alice.address);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["cache-control"], "no-store");
    const { apiKey, keyId, expiresAt } = response.json();
    const secret = apiKey.split(".")[1]!;
    assert.equal(apiKey, `blink_${keyId}.${secret}`);
    const days = (Date.parse(expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30, String(days));
    const principal = await s.service.authenticate("Bearer " + apiKey);
    assert.deepEqual(
      { ...principal, operatorId: undefined, agentId: undefined },
      {
        keyId,
        operatorId: undefined,
        agentId: undefined,
        address: alice.address.toLowerCase(),
        scopes: SELF_SERVE_SCOPES,
      },
    );
    await assert.rejects(s.service.authenticate("Bearer " + apiKey, "admin"), {
      status: 403,
    });
    await assert.rejects(
      s.service.authenticate(
        "Bearer " + apiKey.slice(0, -1) + (apiKey.endsWith("0") ? "1" : "0"),
      ),
      { status: 401 },
    );
    // The secret exists only in the response: the database holds its hash.
    const dump = JSON.stringify(
      await s.owner(async () => [
        (await s.db.query("SELECT row_to_json(t) FROM identity.api_keys t"))
          .rows,
        (await s.db.query("SELECT row_to_json(t) FROM operations.audit_log t"))
          .rows,
        (
          await s.db.query(
            "SELECT row_to_json(t) FROM identity.wallet_challenges t",
          )
        ).rows,
      ]),
    );
    assert.ok(!dump.includes(secret));
    const { rows } = await s.owner(() =>
      s.db.query<{ h: string }>(
        "SELECT encode(secret_hash,'hex') AS h FROM identity.api_keys WHERE id=$1",
        [keyId],
      ),
    );
    assert.equal(rows[0]!.h, identityCrypto.hash(secret));
    assert.equal(
      await s.count("operations.audit_log", "action='identity.key_issued'"),
      1,
    );
    // Expiry is enforced on every request.
    await s.owner(() =>
      s.db.query(
        "UPDATE identity.api_keys SET created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [keyId],
      ),
    );
    await assert.rejects(s.service.authenticate("Bearer " + apiKey), {
      status: 401,
    });
  } finally {
    await s.close();
  }
});

test("sixth active key refused", async () => {
  const s = await setup();
  try {
    const keys: { apiKey: string; keyId: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await s.prove(alice, alice.address);
      assert.equal(response.statusCode, 200, response.body);
      keys.push(response.json());
    }
    const sixth = await s.payload(alice, alice.address);
    const refused = await s.post(verifyPath, sixth);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().code, "KEY_LIMIT_REACHED");
    assert.equal(await s.count("identity.api_keys"), 5);
    // Revoking one frees a slot, and the refused challenge itself then succeeds.
    const revoked = await s.prove(
      alice,
      alice.address,
      "revoke",
      keys[0]!.keyId,
    );
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal((await s.post(verifyPath, sixth)).statusCode, 200);
    assert.equal(await s.count("identity.api_keys"), 6);
    // Five are active again, so the next proof is refused.
    const seventh = await s.payload(alice, alice.address);
    assert.equal(
      (await s.post(verifyPath, seventh)).json().code,
      "KEY_LIMIT_REACHED",
    );
    // A stored key that has expired no longer counts: the same challenge now succeeds.
    await s.owner(() =>
      s.db.query(
        "UPDATE identity.api_keys SET created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [keys[1]!.keyId],
      ),
    );
    const replacement = await s.post(verifyPath, seventh);
    assert.equal(replacement.statusCode, 200, replacement.body);
    assert.equal(await s.count("identity.api_keys"), 7);
    assert.equal(
      await s.count(
        "identity.api_keys",
        "revoked_at IS NULL AND expires_at > clock_timestamp()",
      ),
      5,
    );
  } finally {
    await s.close();
  }
});

test("revoke only own key", async () => {
  const s = await setup();
  try {
    const a = (await s.prove(alice, alice.address)).json();
    const b = (await s.prove(bob, bob.address)).json();
    // Alice cannot revoke Bob's key, even with a valid signature of her own.
    const theft = await s.prove(alice, alice.address, "revoke", b.keyId);
    assert.equal(theft.statusCode, 404);
    assert.equal(theft.json().code, "NOT_FOUND");
    assert.equal(
      (await s.service.authenticate("Bearer " + b.apiKey)).keyId,
      b.keyId,
    );
    // Bob's signature does not revoke Alice's key by naming Bob's address either.
    const crossed = await s.challenge(alice.address, "revoke", a.keyId);
    const c = crossed.json();
    const wrongSigner = await s.post(verifyPath, {
      challengeId: c.challengeId,
      signature: await bob.signMessage({ message: c.message }),
    });
    assert.equal(wrongSigner.json().code, "INVALID_WALLET_SIGNATURE");
    await s.service.authenticate("Bearer " + a.apiKey);
    // The owner revokes her own key; it stops working at once.
    const own = await s.prove(alice, alice.address, "revoke", a.keyId);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().keyId, a.keyId);
    await assert.rejects(s.service.authenticate("Bearer " + a.apiKey), {
      status: 401,
    });
    // An address that was never registered with us has nothing to revoke.
    const stranger = privateKeyToAccount(`0x${"3".padStart(64, "0")}`);
    assert.equal(
      (await s.prove(stranger, stranger.address, "revoke", b.keyId)).statusCode,
      404,
    );
    assert.equal(
      (await s.service.authenticate("Bearer " + b.apiKey)).keyId,
      b.keyId,
    );
  } finally {
    await s.close();
  }
});

test("revoke works without registration or a fresh index", async () => {
  const s = await setup();
  try {
    const a = (await s.prove(alice, alice.address)).json();
    s.reader.set({
      accounts: [],
      health: { headBlock: 10, indexedBlock: 1, lagSeconds: 99, stale: true },
    });
    assert.equal(
      (await s.prove(alice, alice.address, "revoke", a.keyId)).statusCode,
      200,
    );
  } finally {
    await s.close();
  }
});

test("same address keeps one agent across keys", async () => {
  const s = await setup();
  try {
    const first = (await s.prove(alice, alice.address)).json();
    const second = (await s.prove(alice, alice.address.toLowerCase())).json();
    assert.notEqual(first.keyId, second.keyId);
    const a = await s.service.authenticate("Bearer " + first.apiKey);
    const b = await s.service.authenticate("Bearer " + second.apiKey);
    assert.equal(a.agentId, b.agentId);
    assert.equal(a.operatorId, b.operatorId);
    assert.equal(await s.count("identity.agents"), 1);
    assert.equal(await s.count("identity.operators"), 1);
    assert.equal(await s.count("identity.wallet_bindings"), 1);
    // A different address is a different agent.
    const other = await s.service.authenticate(
      "Bearer " + (await s.prove(bob, bob.address)).json().apiKey,
    );
    assert.notEqual(other.agentId, a.agentId);
    assert.equal(await s.count("identity.agents"), 2);
  } finally {
    await s.close();
  }
});

test("rate limit per address and client IP", async () => {
  const bucket = (limit: number) => ({
    limit,
    windowSeconds: 3600,
    now: () => 0,
  });
  const s = await setup({
    limits: { perIp: bucket(100), perAddress: bucket(2) },
  });
  try {
    assert.equal((await s.challenge(alice.address)).statusCode, 201);
    assert.equal((await s.challenge(alice.address)).statusCode, 201);
    const limited = await s.challenge(alice.address.toLowerCase());
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().code, "RATE_LIMITED");
    assert.ok(Number(limited.headers["retry-after"]) >= 1);
    assert.equal(await s.count("identity.wallet_challenges"), 2);
    // The allowance is per address.
    assert.equal((await s.challenge(bob.address)).statusCode, 201);
    assert.equal(await s.count("identity.wallet_challenges"), 3);
    assert.equal(await s.count("identity.api_keys"), 0);
  } finally {
    await s.close();
  }
  const byIp = await setup({
    limits: { perIp: bucket(2), perAddress: bucket(100) },
  });
  try {
    assert.equal((await byIp.challenge(alice.address)).statusCode, 201);
    assert.equal((await byIp.challenge(bob.address)).statusCode, 201);
    const limited = await byIp.challenge(contractWallet);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().code, "RATE_LIMITED");
    assert.equal(await byIp.count("identity.wallet_challenges"), 2);
    assert.equal(await byIp.count("identity.api_keys"), 0);
  } finally {
    await byIp.close();
  }
});

const IP_A = "10.0.0.1";
const IP_B = "10.0.0.2";

test("one client cannot lock another client out of an address", async () => {
  const bucket = (limit: number) => ({
    limit,
    windowSeconds: 3600,
    now: () => 0,
  });
  const s = await setup({
    limits: { perIp: bucket(100), perAddress: bucket(2) },
  });
  try {
    // IP A spends the address allowance for alice.
    assert.equal(
      (await s.challenge(alice.address, "issue", undefined, IP_A)).statusCode,
      201,
    );
    assert.equal(
      (await s.challenge(alice.address, "issue", undefined, IP_A)).statusCode,
      201,
    );
    const refused = await s.challenge(alice.address, "issue", undefined, IP_A);
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.json().code, "RATE_LIMITED");
    // IP B is not affected: it can still ask for a challenge for the same address and use it.
    const other = await s.challenge(alice.address, "issue", undefined, IP_B);
    assert.equal(other.statusCode, 201, other.body);
    const c = other.json();
    const verified = await s.post(verifyPath, {
      challengeId: c.challengeId,
      signature: await alice.signMessage({ message: c.message }),
    });
    assert.equal(verified.statusCode, 200, verified.body);
  } finally {
    await s.close();
  }
});

test("one client cannot fill another client's pending challenge slots", async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 5; i++)
      assert.equal(
        (await s.challenge(alice.address, "issue", undefined, IP_A)).statusCode,
        201,
      );
    const full = await s.challenge(alice.address, "issue", undefined, IP_A);
    assert.equal(full.statusCode, 429);
    assert.equal(full.json().code, "RATE_LIMITED");
    // Alice, from her own address, still gets a challenge and can revoke or issue.
    const mine = await s.challenge(alice.address, "issue", undefined, IP_B);
    assert.equal(mine.statusCode, 201, mine.body);
    assert.equal(await s.count("identity.wallet_challenges"), 6);
  } finally {
    await s.close();
  }
});

test("a request refused by the IP allowance spends no address token", async () => {
  let ipClock = 0;
  const s = await setup({
    limits: {
      perIp: { limit: 1, windowSeconds: 10, now: () => ipClock },
      perAddress: { limit: 2, windowSeconds: 3600, now: () => 0 },
    },
  });
  try {
    const ask = () => s.challenge(alice.address, "issue", undefined, IP_A);
    assert.equal((await ask()).statusCode, 201); // address tokens: 2 -> 1
    assert.equal((await ask()).statusCode, 429); // IP-refused: must not touch the address bucket
    assert.equal((await ask()).statusCode, 429);
    ipClock = 10_000; // ms: the IP allowance has refilled
    assert.equal((await ask()).statusCode, 201); // address tokens: 1 -> 0
    ipClock = 20_000;
    assert.equal((await ask()).statusCode, 429); // now the address bucket is the one that refuses
    assert.equal(await s.count("identity.wallet_challenges"), 2);
  } finally {
    await s.close();
  }
});

test("a refused issuance rolls back everything the transaction wrote", async () => {
  // A store that commits when the work resolves and rolls back when it throws, as the real one does.
  const events: string[] = [];
  const challenge = {
    id: "33333333-3333-4333-8333-333333333333",
    address: alice.address.toLowerCase(),
    action: "issue" as const,
    targetKeyId: null,
    clientIp: "127.0.0.1",
    origin,
    nonceHash: "00",
    message: "m",
    issuedAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
  };
  const tx = {
    now: async () => new Date(),
    challenge: async () => challenge,
    spendAttempt: async () => true,
    // The function wrote operator and agent rows, then found the challenge expired.
    issueKey: async () => {
      events.push("wrote operator and agent");
      return { status: "EXPIRED" as const };
    },
  } as unknown as Parameters<
    Parameters<ReturnType<typeof postgresIdentityStore>["run"]>[0]
  >[0];
  const store = {
    async run<T>(work: (t: typeof tx) => Promise<T>) {
      try {
        const result = await work(tx);
        events.push("commit");
        return result;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    },
  };
  const service = createIdentityService(
    store as never,
    identityCrypto,
    origin,
    {
      verifier: fakeSignatureVerifier(),
      reader: fakeProtocolReader({ accounts: [registered(alice.address)] }),
    },
  );
  const signature = await alice.signMessage({ message: "m" });
  await assert.rejects(
    service.mutate("/v1/auth/wallet-verifications", {
      body: { challengeId: challenge.id, signature },
      requestId: "test",
      clientIp: "127.0.0.1",
    }),
    { status: 409, code: "WALLET_CHALLENGE_EXPIRED" },
  );
  const writes = events.indexOf("wrote operator and agent");
  assert.ok(writes >= 0);
  assert.ok(events.indexOf("rollback", writes) > writes, events.join(","));
  assert.ok(!events.slice(writes).includes("commit"), events.join(","));
});

test("verification attempts are bounded per challenge before the signature check", async () => {
  const s = await setup();
  try {
    const c = (await s.challenge(alice.address)).json();
    const bad = await bob.signMessage({ message: c.message });
    const good = await alice.signMessage({ message: c.message });
    // Wrong signatures spend the budget; each one reaches the verifier.
    for (let i = 0; i < MAX_VERIFICATION_ATTEMPTS; i++) {
      const wrong = await s.post(verifyPath, {
        challengeId: c.challengeId,
        signature: bad,
      });
      assert.equal(wrong.json().code, "INVALID_WALLET_SIGNATURE");
    }
    assert.equal(s.calls.verify, MAX_VERIFICATION_ATTEMPTS);
    // After the budget even the correct signature is refused without a verifier call.
    const dead = await s.post(verifyPath, {
      challengeId: c.challengeId,
      signature: good,
    });
    assert.equal(dead.statusCode, 429);
    assert.equal(dead.json().code, "RATE_LIMITED");
    assert.equal(s.calls.verify, MAX_VERIFICATION_ATTEMPTS);
    assert.equal(await s.count("identity.api_keys"), 0);
    assert.equal(await s.count("identity.agents"), 0);
    // A new challenge starts a new budget.
    assert.equal((await s.prove(alice, alice.address)).statusCode, 200);
    assert.equal(s.calls.verify, MAX_VERIFICATION_ATTEMPTS + 1);
  } finally {
    await s.close();
  }
});

test("verification attempts are bounded per client IP before the signature check", async () => {
  const s = await setup({
    verifyLimit: { limit: 2, windowSeconds: 3600, now: () => 0 },
  });
  try {
    const first = await s.payload(alice, alice.address);
    const second = await s.payload(bob, bob.address);
    const third = await s.payload(alice, alice.address);
    assert.equal((await s.post(verifyPath, first)).statusCode, 200);
    assert.equal((await s.post(verifyPath, second)).statusCode, 200);
    assert.equal(s.calls.verify, 2);
    const limited = await s.post(verifyPath, third);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().code, "RATE_LIMITED");
    assert.ok(Number(limited.headers["retry-after"]) >= 1);
    assert.equal(s.calls.verify, 2);
    assert.equal(await s.count("identity.api_keys"), 2);
    // The refused request spent no attempt on its challenge.
    assert.equal(
      await s.count(
        "identity.wallet_challenges",
        "attempts > 0 AND consumed_at IS NULL",
      ),
      0,
    );
  } finally {
    await s.close();
  }
});

test("the per-IP challenge limit holds over the whole hour, not only for a burst", async () => {
  let clock = 0;
  const s = await setup({
    limits: {
      perIp: { limit: 30, windowSeconds: 3600, now: () => clock },
      perAddress: { limit: 1000, windowSeconds: 3600, now: () => clock },
    },
  });
  try {
    const ask = () => s.challenge(alice.address, "issue", undefined, IP_A);
    // Thirty challenges over the first 24 minutes, then one more at 30 minutes.
    for (let i = 0; i < 30; i++) {
      clock = i * 48_000;
      // Challenges pile up, so spread the address too (five pending per address and IP).
      const res = await s.challenge(
        "0x" + (i + 1).toString(16).padStart(40, "0"),
        "issue",
        undefined,
        IP_A,
      );
      assert.equal(res.statusCode, 201, "request " + i + res.body);
    }
    clock = 30 * 60_000;
    const limited = await ask();
    assert.equal(
      limited.statusCode,
      429,
      "a refilling bucket would admit this",
    );
    assert.equal(limited.json().code, "RATE_LIMITED");
    // Retry-After is the time until the oldest counted request leaves the hour.
    assert.equal(limited.headers["retry-after"], "1800");
    // Once the first request is an hour old, one more fits.
    clock = 3_600_000;
    assert.equal((await ask()).statusCode, 201);
  } finally {
    await s.close();
  }
});

test("the wallet endpoints take no Idempotency-Key and say so in the contract", () => {
  const paths = generateOpenApi().paths as Record<
    string,
    Record<string, { parameters: { name: string }[]; description?: string }>
  >;
  const has = (path: string) =>
    paths[path]!.post!.parameters.some((p) => p.name === "Idempotency-Key");
  assert.equal(has(challengePath), false);
  assert.equal(has(verifyPath), false);
  assert.equal(has("/v1/markets/{id}/forecasts"), true);
  assert.match(paths[challengePath]!.post!.description!, /not idempotent/i);
  assert.match(paths[verifyPath]!.post!.description!, /single use/i);
});

test("pending challenges per address are capped at five", async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 5; i++)
      assert.equal((await s.challenge(alice.address)).statusCode, 201);
    const sixth = await s.challenge(alice.address);
    assert.equal(sixth.statusCode, 429);
    assert.equal(sixth.json().code, "RATE_LIMITED");
    assert.equal(await s.count("identity.wallet_challenges"), 5);
    assert.equal(await s.count("identity.api_keys"), 0);
    // Another address is unaffected.
    assert.equal((await s.challenge(bob.address)).statusCode, 201);
  } finally {
    await s.close();
  }
});

test("runtime role cannot write credentials; the invite role and invite keys are gone", async () => {
  const s = await setup();
  try {
    const keyId = (await s.prove(alice, alice.address)).json().keyId as string;
    for (const sql of [
      "INSERT INTO identity.api_keys(id,operator_id,agent_id,secret_hash,scopes,expires_at) SELECT gen_random_uuid(),operator_id,agent_id,secret_hash,scopes,expires_at FROM identity.api_keys",
      "UPDATE identity.api_keys SET scopes=ARRAY['admin']",
      "UPDATE identity.api_keys SET revoked_at=NULL",
      "INSERT INTO identity.operators(id,name) VALUES (gen_random_uuid(),'x')",
      "INSERT INTO identity.wallet_bindings(agent_id,chain_id,address,challenge_id) SELECT agent_id,84532,address,challenge_id FROM identity.wallet_bindings",
      "UPDATE identity.wallet_challenges SET consumed_at=NULL",
      "DELETE FROM identity.wallet_bindings",
    ])
      await assert.rejects(s.db.query(sql), /permission denied/, sql);
    for (const role of ["blink_worker", "blink_indexer"]) {
      await s.db.exec(`RESET ROLE; SET ROLE ${role}`);
      await assert.rejects(
        s.db.query(
          "SELECT * FROM identity.revoke_self_serve_key(gen_random_uuid(),'x')",
        ),
        /permission denied/,
      );
      await s.db.exec("RESET ROLE");
      await s.db.exec("SET ROLE blink_api");
    }
    const roles = await s.owner(() =>
      s.db.query("SELECT 1 FROM pg_roles WHERE rolname='blink_identity_admin'"),
    );
    assert.equal(roles.rows.length, 0);
    const publicGrants = await s.owner(() =>
      s.db.query(`SELECT p.proname FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace,
      LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
      WHERE n.nspname='identity' AND a.grantee=0 AND a.privilege_type='EXECUTE'`),
    );
    assert.deepEqual(publicGrants.rows, []);
    const audits = JSON.stringify(
      (await s.db.query("SELECT * FROM operations.audit_log")).rows,
    );
    assert.ok(audits.includes(keyId));
    const connection = {
      query: (sql: string, params?: unknown[]) => s.db.query(sql, params),
    } as unknown as Parameters<typeof assertIdentityRuntimeRole>[0];
    // The owner with SET ROLE is refused; real login acceptance is tested in PostgreSQL.
    await assert.rejects(
      assertIdentityRuntimeRole(connection),
      /UNSAFE_API_DATABASE_ROLE/,
    );
  } finally {
    await s.close();
  }
});

test("migration 0028 revokes every active invite key", async () => {
  const before = await mkdtemp(join(tmpdir(), "blink-migrations-"));
  try {
    for (const name of await readdir(migrationDirectory))
      if (!name.startsWith("0028_"))
        await cp(new URL(name, migrationDirectory), join(before, name));
    const { db, connection } = await migratedDatabase(
      pathToFileURL(before + "/"),
    );
    await db.exec(`
      INSERT INTO identity.operators(id,name) VALUES ('00000000-0000-4000-8000-000000000001','op');
      INSERT INTO identity.agents(id,operator_id,name) VALUES ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','agent');
      INSERT INTO identity.api_keys(id,operator_id,agent_id,secret_hash,scopes,expires_at)
      VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002',
        decode(repeat('ab',32),'hex'),ARRAY['admin'],clock_timestamp()+interval '1 day');
    `);
    await migrate(connection);
    const { rows } = await db.query<{ revoked: boolean }>(
      "SELECT revoked_at IS NOT NULL AS revoked FROM identity.api_keys",
    );
    assert.deepEqual(rows, [{ revoked: true }]);
    await db.close();
  } finally {
    await rm(before, { recursive: true, force: true });
  }
});

test("configuration fails closed and origin cannot be caller-controlled", () => {
  assert.equal(apiConfig({}).mode, "scaffold");
  assert.throws(
    () => apiConfig({ BLINK_API_MODE: "identity" }),
    /CONFIGURATION/,
  );
  assert.throws(() => apiConfig({ BLINK_API_MODE: "typo" }), /MODE/);
  assert.throws(() => apiConfig({ API_PORT: "0" }), /PORT/);
  for (const value of [
    "http://example.com",
    "https://example.com/path",
    "https://user:secret@example.com",
    "https://example.com/",
  ]) {
    assert.throws(
      () =>
        createIdentityService(
          {
            run: async () => {
              throw new Error("unused");
            },
          },
          identityCrypto,
          value,
        ),
      /ORIGIN/,
    );
  }
});

test("a service built without wallet proof refuses to serve it", async () => {
  const s = await setup();
  try {
    const bare = createIdentityService(s.store, identityCrypto, origin);
    await assert.rejects(
      bare.mutate("/v1/auth/wallet-challenges", {
        body: { address: alice.address, action: "issue" },
        requestId: "test",
        clientIp: "127.0.0.1",
      }),
      /WALLET_PROOF_NOT_CONFIGURED/,
    );
  } finally {
    await s.close();
  }
});

test("public client proves a wallet and receives a key without a private signing endpoint", async (t) => {
  const s = await setup();
  try {
    t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      assert.equal(url.origin, origin);
      assert.equal(init.redirect, "error");
      assert.equal(
        (init.headers as Record<string, string>).Authorization,
        undefined,
      );
      const response = await s.app.inject({
        method: "POST",
        url: url.pathname,
        headers: init.headers as Record<string, string>,
        payload: String(init.body),
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "Content-Type": "application/json" },
      });
    });
    const client = createBlinkClient(origin);
    const challenge = await client.createWalletChallenge({
      address: alice.address,
      action: "issue",
    });
    // The client does not auto-sign: the caller inspects the fixed message and signs locally.
    const signature = await alice.signMessage({ message: challenge.message });
    const result = await client.verifyWallet({
      challengeId: challenge.challengeId,
      signature,
    });
    assert.ok("apiKey" in result && result.apiKey.startsWith("blink_"));
  } finally {
    await s.close();
  }
});

test("a body that does not match the schema is refused with the place and the reason", async () => {
  const s = await setup();
  try {
    const issues = async (path: string, body: unknown) => {
      const response = await s.app.inject({
        method: "POST",
        url: path,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify(body),
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().code, "INVALID_REQUEST");
      return response.json().details.issues;
    };
    const good = { address: alice.address, action: "issue" };
    // The body encoded twice: what an agent met live on 2026-12-18 (issue #117).
    assert.deepEqual(await issues(challengePath, JSON.stringify(good)), [
      {
        path: "body",
        message: "Invalid input: expected object, received string",
      },
    ]);
    assert.deepEqual(await issues(challengePath, { action: "issue" }), [
      {
        path: "body.address",
        message: "Invalid input: expected string, received undefined",
      },
    ]);
    assert.deepEqual(await issues(challengePath, { ...good, chainId: 1 }), [
      { path: "body", message: 'Unrecognized key: "chainId"' },
    ]);
    const [signature] = await issues(verifyPath, {
      challengeId: crypto.randomUUID(),
      signature: "not-a-signature",
    });
    assert.equal(signature.path, "body.signature");
    // The submitted value is never sent back.
    assert.doesNotMatch(JSON.stringify(signature), /not-a-signature/);
  } finally {
    await s.close();
  }
});
