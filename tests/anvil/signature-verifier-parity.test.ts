import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  createPublicClient,
  http,
  parseSignature,
  serializeCompactSignature,
  serializeErc6492Signature,
  signatureToCompactSignature,
  zeroAddress,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { viemSignatureVerifier } from "../../packages/adapters/src/signature-verifier.ts";
import {
  SignatureCheckUnavailable,
  type SignatureVerifier,
} from "../../packages/ports/src/signature.ts";
import { startAnvil, type Anvil } from "../helpers/anvil.ts";
import {
  contractWalletArtifacts,
  counterfactualWallet,
  saltOf,
} from "../helpers/contract-wallet.ts";
import { fakeSignatureVerifier } from "../helpers/signature-verifier.ts";

// The application services are tested against fakeSignatureVerifier. Here the same inputs go to it
// and to viemSignatureVerifier; every row also names the right answer, so that two verifiers that
// are wrong together do not pass. The intended differences are listed in the last test.

const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ERC6492_MAGIC = "6492".repeat(16);
const MESSAGE = "Blink wallet proof 0x1234";
const typed = (n: bigint) =>
  ({
    domain: { name: "Blink RFQ", version: "0.2", chainId: 84532 },
    types: { Ping: [{ name: "n", type: "uint256" }] },
    primaryType: "Ping",
    message: { n },
  }) as const;

const word = (n: bigint) => n.toString(16).padStart(64, "0");
const parts = (signature: Hex) => ({
  r: signature.slice(2, 66),
  s: BigInt(`0x${signature.slice(66, 130)}`),
  v: Number(`0x${signature.slice(130)}`),
});

/** Every encoding under test, made from one canonical signature. */
const encodings: Record<string, (signature: Hex) => string> = {
  canonical: (sig) => sig,
  "upper-case hex": (sig) => `0x${sig.slice(2).toUpperCase()}`,
  "high s": (sig) => {
    const { r, s, v } = parts(sig);
    return `0x${r}${word(SECP256K1_N - s)}${v === 27 ? "1c" : "1b"}`;
  },
  "v as 0 or 1": (sig) => `${sig.slice(0, -2)}0${parts(sig).v - 27}`,
  "v of 5": (sig) => `${sig.slice(0, -2)}05`,
  "compact (EIP-2098)": (sig) =>
    serializeCompactSignature(signatureToCompactSignature(parseSignature(sig))),
  "64 bytes": (sig) => sig.slice(0, -2),
  "66 bytes": (sig) => `${sig}00`,
  "half a byte short": (sig) => sig.slice(0, -1),
  "half a byte long": (sig) => `${sig}0`,
  empty: () => "0x",
  "not hex": () => "not a signature",
  "r off the curve": () => `0x${word(5n)}${word(1n)}1b`,
  "r of zero": () => `0x${word(0n)}${word(1n)}1b`,
  "s of zero": () => `0x${word(1n)}${word(0n)}1b`,
  "ERC-6492 suffix on no wrapper": (sig) => `${sig}${ERC6492_MAGIC}`,
};
/** The encodings that carry a canonical signature; every other one is invalid for everybody. */
const CANONICAL = new Set(["canonical", "upper-case hex"]);

type Outcome = boolean | string;
async function outcome(check: Promise<{ valid: boolean }>): Promise<Outcome> {
  try {
    return (await check).valid;
  } catch (error) {
    return (error as Error).name;
  }
}

type Signed = "message" | "typed data";
const kinds: Signed[] = ["message", "typed data"];

/** A signature over the checked content, or with `other` over content that is not checked. */
const sign = (by: LocalAccount, kind: Signed, other = false) =>
  kind === "message"
    ? by.signMessage({ message: other ? "something else" : MESSAGE })
    : by.signTypedData(typed(other ? 8n : 7n));

const ask = (
  verifier: SignatureVerifier,
  kind: Signed,
  address: Address,
  signature: string,
) =>
  outcome(
    kind === "message"
      ? verifier.verifyMessage({
          address,
          message: MESSAGE,
          signature: signature as Hex,
        })
      : verifier.verifyTypedData({
          address,
          typedData: typed(7n),
          signature: signature as Hex,
        }),
  );

let anvil: Anvil;
let owner: LocalAccount;
let stranger: LocalAccount;
let factory: Address;
/** MockErc1271Wallet, owned by `owner`: accepting, refusing and reverting. */
let wallet: Address;
let refusing: Address;
let reverting: Address;
let real: SignatureVerifier;
let fake: ReturnType<typeof fakeSignatureVerifier>;

async function deploy(
  kind: "wallet" | "factory",
  args: readonly unknown[] = [],
) {
  const artifacts = contractWalletArtifacts();
  const { abi, bytecode } = artifacts[kind];
  const receipt = await anvil.publicClient.waitForTransactionReceipt({
    hash: await anvil
      .wallet(anvil.accounts.admin)
      .deployContract({ abi, bytecode, args }),
  });
  assert.equal(receipt.status, "success");
  return receipt.contractAddress!;
}

async function setMode(at: Address, mode: number) {
  const receipt = await anvil.publicClient.waitForTransactionReceipt({
    hash: await anvil.wallet(owner).writeContract({
      address: at,
      abi: contractWalletArtifacts().wallet.abi,
      functionName: "setMode",
      args: [mode],
    }),
  });
  assert.equal(receipt.status, "success");
}

before(async () => {
  anvil = await startAnvil();
  owner = anvil.accounts.maker;
  stranger = anvil.accounts.taker;
  factory = await deploy("factory");
  wallet = await deploy("wallet", [owner.address]);
  refusing = await deploy("wallet", [owner.address]);
  reverting = await deploy("wallet", [owner.address]);
  await setMode(refusing, 1);
  await setMode(reverting, 2);
  real = viemSignatureVerifier(anvil.publicClient);
  // A wallet that refuses or reverts is not listed: the fake has no other way to say no.
  fake = fakeSignatureVerifier({
    contractWallets: { [wallet]: owner.address },
  });
});
after(() => anvil.stop());

/** Asks both, and says which rows differ from the expected answer. */
async function compare(
  rows: {
    label: string;
    kind: Signed;
    address: Address;
    signature: string;
    expected: Outcome;
  }[],
) {
  const wrong: string[] = [];
  for (const { label, kind, address, signature, expected } of rows) {
    const got = {
      real: await ask(real, kind, address, signature),
      fake: await ask(fake, kind, address, signature),
    };
    if (got.real !== expected || got.fake !== expected)
      wrong.push(
        `${label} (${kind}): expected ${expected}, real ${got.real}, fake ${got.fake}`,
      );
  }
  assert.deepEqual(wrong, []);
}

test("every encoding of the owner's signature, for an EOA, a wallet and others", async () => {
  const targets: [string, Address, boolean][] = [
    ["the signer", owner.address, true],
    ["the signer in lower case", owner.address.toLowerCase() as Address, true],
    ["another address", stranger.address, false],
    ["the signer's ERC-1271 wallet", wallet, true],
    ["a wallet that refuses", refusing, false],
    ["a wallet that reverts", reverting, false],
    ["a contract that is no wallet", factory, false],
    // ecrecover answers zero for what it cannot recover: that is not a signature by this address.
    ["the zero address", zeroAddress, false],
  ];
  const rows = [];
  for (const kind of kinds) {
    const signature = await sign(owner, kind);
    for (const [target, address, accepts] of targets)
      for (const [name, encode] of Object.entries(encodings))
        rows.push({
          label: `${target}, ${name}`,
          kind,
          address,
          signature: encode(signature),
          expected: accepts && CANONICAL.has(name),
        });
  }
  await compare(rows);
});

test("another key's signature and a signature over other content are invalid", async () => {
  const rows = [];
  for (const kind of kinds)
    for (const [target, address] of [
      ["EOA", owner.address],
      ["wallet", wallet],
    ] as const) {
      rows.push({
        label: `${target}, signed by another key`,
        kind,
        address,
        signature: await sign(stranger, kind),
        expected: false,
      });
      rows.push({
        label: `${target}, signed over other content`,
        kind,
        address,
        signature: await sign(owner, kind, true),
        expected: false,
      });
    }
  await compare(rows);
});

test("the zero address signs nothing that carries a signer", async () => {
  const rows = [];
  for (const kind of kinds)
    rows.push({
      label: "zero address, another signer",
      kind,
      address: zeroAddress,
      signature: await sign(owner, kind),
      expected: false,
    });
  await compare(rows);
});

test("ERC-6492 wrappers: a deployed and an undeployed wallet, and an EOA", async () => {
  const counterfactual = counterfactualWallet(
    factory,
    owner.address,
    saltOf(1),
  );
  // Listed like a deployed one: the fake does not run the factory call.
  fake = fakeSignatureVerifier({
    contractWallets: {
      [wallet]: owner.address,
      [counterfactual.address]: owner.address,
    },
  });
  const rows = [];
  for (const kind of kinds) {
    const signature = await sign(owner, kind);
    for (const [target, address, data, accepts] of [
      ["deployed wallet", wallet, "0x", true],
      [
        "undeployed wallet",
        counterfactual.address,
        counterfactual.factoryData,
        true,
      ],
      ["EOA", owner.address, "0x", false],
    ] as const)
      for (const [name, inner] of [
        ["canonical", signature],
        ["high s", encodings["high s"]!(signature) as Hex],
        ["v as 0 or 1", encodings["v as 0 or 1"]!(signature) as Hex],
        ["another key", await sign(stranger, kind)],
      ] as const)
        rows.push({
          label: `${target}, wrapped ${name}`,
          kind,
          address,
          signature: serializeErc6492Signature({
            address: factory,
            data,
            signature: inner,
          }),
          expected: accepts && name === "canonical",
        });
  }
  await compare(rows);
});

test("a chain that cannot answer is unavailable for both, whatever the signature", async () => {
  const dead = viemSignatureVerifier(
    createPublicClient({
      transport: http("http://127.0.0.1:1", { retryCount: 0, timeout: 2000 }),
    }),
  );
  const down = fakeSignatureVerifier();
  down.setUnavailable(true);
  for (const kind of kinds) {
    const signature = await sign(owner, kind);
    for (const [name, encode] of Object.entries(encodings))
      for (const verifier of [dead, down])
        assert.equal(
          await ask(verifier, kind, owner.address, encode(signature)),
          new SignatureCheckUnavailable().name,
          `${name} (${kind})`,
        );
  }
});

// Faults of the caller, not of the chain or the signature. The real verifier reports them as an
// outage (or as invalid); the fake lets them through loudly, so that a test cannot take a bug in a
// service for an outage. A change on either side turns this red.
test("intended differences: what is not a check at all", async () => {
  const signature = await sign(owner, "typed data");
  const unhashable = {
    address: owner.address,
    typedData: { ...typed(7n), types: {} },
    signature,
  };
  assert.equal(
    await outcome(real.verifyTypedData(unhashable)),
    "SignatureCheckUnavailable",
  );
  assert.equal(await outcome(fake.verifyTypedData(unhashable)), "BaseError");

  const nothing = {
    address: owner.address,
    message: MESSAGE,
    signature: undefined as unknown as Hex,
  };
  assert.equal(await outcome(real.verifyMessage(nothing)), false);
  assert.equal(await outcome(fake.verifyMessage(nothing)), "TypeError");

  const notAnAddress = {
    address: "0x12" as Address,
    message: MESSAGE,
    signature,
  };
  assert.equal(
    await outcome(real.verifyMessage(notAnAddress)),
    "SignatureCheckUnavailable",
  );
  assert.equal(await outcome(fake.verifyMessage(notAnAddress)), false);
});
