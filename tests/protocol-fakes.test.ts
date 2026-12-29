import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { SignatureCheckUnavailable } from "../packages/ports/src/index.ts";
import {
  RoleName,
  type ProtocolAccount,
  type ProtocolMarket,
} from "../packages/schemas/src/index.ts";
import { fakeProtocolReader } from "./helpers/protocol-reader.ts";
import { fakeSignatureVerifier } from "./helpers/signature-verifier.ts";

const alice = "0x00000000000000000000000000000000000000a1";
const noRole = {
  stakeMicros: "0",
  active: false,
  exitRequestedAt: null,
  openObligations: 0,
};
const account: ProtocolAccount = {
  address: alice,
  registered: true,
  roles: {
    ...Object.fromEntries(RoleName.options.map((r) => [r, { ...noRole }])),
    MAKER: {
      stakeMicros: "100000000",
      active: true,
      exitRequestedAt: null,
      openObligations: 0,
    },
    TAKER: {
      stakeMicros: "99999999",
      active: true,
      exitRequestedAt: null,
      openObligations: 0,
    },
  } as ProtocolAccount["roles"],
  credit: {
    ...Object.fromEntries(
      RoleName.options.map((r) => [r, { value: 0, updatedAt: 0 }]),
    ),
    MAKER: { value: 40, updatedAt: 1000 },
  } as ProtocolAccount["credit"],
};
const market = (
  id: string,
  state: ProtocolMarket["state"],
): ProtocolMarket => ({
  marketId: id,
  creator: alice,
  class: "B",
  state,
  templateId: "0x" + "1".repeat(64),
  specHash: "0x" + id.padStart(64, "0"),
  specUri: "ipfs://x",
  replay: false,
  openAt: 1,
  closeAt: 2,
  proposalDeadline: 3,
  hardDeadline: 4,
  maxPairs: "10",
  mintedPairs: "0",
  escrowMicros: "0",
  feePoolMicros: "0",
  finalOutcome: null,
  feesDistributed: false,
  creationChallenged: false,
});

test("fakeProtocolReader mirrors registry role and credit-decay rules", async () => {
  const reader = fakeProtocolReader({ accounts: [account] });
  assert.equal(await reader.hasRole(alice, "MAKER"), true);
  assert.equal(
    await reader.hasRole(alice, "TAKER"),
    false,
    "stake below minRoleStake",
  );
  assert.equal(
    await reader.hasRole(alice, "JUROR"),
    true,
    "registration is enough",
  );
  const half = 2_592_000;
  assert.equal(await reader.creditAt(alice, "MAKER", 1000 + half - 1), 40);
  assert.equal(await reader.creditAt(alice, "MAKER", 1000 + half), 20);
  assert.equal(await reader.creditAt(alice, "MAKER", 1000 + 3 * half), 5);
  assert.equal(await reader.creditAt(alice, "MAKER", 1000 + 32 * half), 0);
  assert.equal(await reader.hasRole("0x" + "9".repeat(40), "MAKER"), false);
});

test("fakeProtocolReader pages markets and exposes settable health", async () => {
  const reader = fakeProtocolReader({
    markets: [market("3", "OPEN"), market("1", "OPEN"), market("2", "FINAL")],
  });
  const first = await reader.markets({ limit: 2 });
  assert.deepEqual(
    first.items.map((m) => m.marketId),
    ["1", "2"],
  );
  assert.equal(first.next, "2");
  const rest = await reader.markets({ limit: 2, after: first.next! });
  assert.deepEqual(
    rest.items.map((m) => m.marketId),
    ["3"],
  );
  assert.equal(rest.next, null);
  assert.deepEqual(
    (await reader.markets({ states: ["FINAL"], limit: 5 })).items.map(
      (m) => m.marketId,
    ),
    ["2"],
  );
  reader.set({
    health: { headBlock: 9, indexedBlock: 1, lagSeconds: 99, stale: true },
  });
  assert.equal((await reader.health()).stale, true);
  assert.equal(await reader.digest("0x" + "a".repeat(64)), "UNUSED");
});

test("fakeProtocolReader pages markets in descending id order", async () => {
  const reader = fakeProtocolReader({
    markets: [market("3", "OPEN"), market("1", "FINAL"), market("2", "OPEN"), market("10", "FINAL")],
  });
  const first = await reader.markets({ limit: 2, order: "desc" });
  assert.deepEqual(
    first.items.map((m) => m.marketId),
    ["10", "3"],
  );
  assert.equal(first.next, "3");
  const rest = await reader.markets({ limit: 2, order: "desc", after: first.next! });
  assert.deepEqual(
    rest.items.map((m) => m.marketId),
    ["2", "1"],
  );
  assert.equal(rest.next, null);
  assert.deepEqual(
    (await reader.markets({ states: ["FINAL"], limit: 5, order: "desc" })).items.map((m) => m.marketId),
    ["10", "1"],
  );
  assert.deepEqual(
    (await reader.markets({ limit: 2 })).items.map((m) => m.marketId),
    ["1", "2"],
  );
});

test("fakeSignatureVerifier recovers EOAs, honours listed wallets and can go unavailable", async () => {
  const owner = privateKeyToAccount(
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  );
  const wallet = "0x00000000000000000000000000000000000000b2";
  const verifier = fakeSignatureVerifier({
    contractWallets: { [wallet]: owner.address },
  });
  const signature = await owner.signMessage({ message: "hi" });
  assert.equal(
    (
      await verifier.verifyMessage({
        address: owner.address,
        message: "hi",
        signature,
      })
    ).valid,
    true,
  );
  assert.equal(
    (
      await verifier.verifyMessage({
        address: wallet,
        message: "hi",
        signature,
      })
    ).valid,
    true,
  );
  assert.equal(
    (await verifier.verifyMessage({ address: alice, message: "hi", signature }))
      .valid,
    false,
  );
  verifier.setUnavailable(true);
  await assert.rejects(
    verifier.verifyMessage({ address: alice, message: "hi", signature }),
    SignatureCheckUnavailable,
  );
});

const signerOfFakeChecks = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const order = {
  domain: { name: "Blink", chainId: 1 },
  primaryType: "Order",
  types: { Order: [{ name: "amount", type: "uint256" }] },
  message: { amount: 1n },
} as const;

test("fakeSignatureVerifier reads a malformed signature or another signer as invalid", async () => {
  const verifier = fakeSignatureVerifier();
  const { address } = signerOfFakeChecks;
  const signature = await signerOfFakeChecks.signTypedData(order);
  const valid = async (signature: string) =>
    (
      await verifier.verifyTypedData({
        address,
        typedData: order,
        signature: signature as `0x${string}`,
      })
    ).valid;
  assert.equal(await valid(signature), true);
  const byAnother = await privateKeyToAccount(
    `0x${"1".repeat(64)}`,
  ).signTypedData(order);
  assert.equal(await valid(byAnother), false);
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const curveOrder =
    0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  for (const [what, malformed] of Object.entries({
    "not hex": "not a signature",
    empty: "0x",
    "too short": "0x1234",
    "unknown v": `0x${word(1n)}${word(1n)}05`,
    "r of zero": `0x${word(0n)}${word(1n)}1b`,
    "s of the curve order": `0x${word(1n)}${word(curveOrder)}1b`,
    "r off the curve": `0x${word(5n)}${word(1n)}1b`,
  }))
    assert.equal(await valid(malformed), false, what);
});

test("fakeSignatureVerifier fails on what it cannot check instead of answering invalid", async () => {
  const verifier = fakeSignatureVerifier();
  const { address } = signerOfFakeChecks;
  const signature = await signerOfFakeChecks.signTypedData(order);
  const typed = (typedData: unknown) =>
    verifier.verifyTypedData({
      address,
      typedData: typedData as Parameters<
        typeof verifier.verifyTypedData
      >[0]["typedData"],
      signature,
    });
  await assert.rejects(
    typed({
      ...order,
      types: { Order: [{ name: "item", type: "Item" }] },
      message: { item: { id: 1n } },
    }),
    { name: "InvalidTypedDataTypeError" },
    "a type missing from types",
  );
  await assert.rejects(
    typed({ ...order, types: {} }),
    /Invalid primary type/,
    "a primary type missing from types",
  );
  await assert.rejects(
    typed({ ...order, domain: { verifyingContract: "0x12" } }),
    { name: "InvalidAddressError" },
    "a domain of the wrong shape",
  );
  await assert.rejects(
    typed({ ...order, message: {} }),
    TypeError,
    "a field missing from the message",
  );
  await assert.rejects(
    verifier.verifyMessage({
      address,
      message: "hi",
      signature: undefined as unknown as `0x${string}`,
    }),
    TypeError,
    "no signature at all",
  );
});

test("fakeProtocolReader passes the shared indexed-reader contract", async () => {
  const { assertReaderContract, readerContractState } =
    await import("./helpers/protocol-reader-contract.ts");
  await assertReaderContract(fakeProtocolReader(readerContractState()));
});
