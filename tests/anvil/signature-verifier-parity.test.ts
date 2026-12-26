import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  createPublicClient,
  hashMessage,
  hashTypedData,
  http,
  parseSignature,
  recoverAddress,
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
// are wrong together do not pass. The intended differences are the last tests.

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

/** What is signed and checked. The `before` hook picks, for each kind, one that the owner signs with v 27 and one with v 28. */
type Content = { kind: "message" | "typed data"; n: number; label: string };
let contents: Content[];

const message = (n: number) => `${MESSAGE} ${n}`;

/** A signature over the checked content, or with `other` over content that is not checked. */
const sign = (by: LocalAccount, { kind, n }: Content, other = false) => {
  const signed = other ? n + 1000 : n;
  return kind === "message"
    ? by.signMessage({ message: message(signed) })
    : by.signTypedData(typed(BigInt(signed)));
};

const ask = (
  verifier: SignatureVerifier,
  { kind, n }: Content,
  address: Address,
  signature: string,
) =>
  outcome(
    kind === "message"
      ? verifier.verifyMessage({
          address,
          message: message(n),
          signature: signature as Hex,
        })
      : verifier.verifyTypedData({
          address,
          typedData: typed(BigInt(n)),
          signature: signature as Hex,
        }),
  );

/** Signing is deterministic, so the search finds the same content in every run. */
async function withRecoveryByte(
  by: LocalAccount,
  kind: Content["kind"],
  v: 27 | 28,
): Promise<Content> {
  for (let n = 0; n < 64; n++) {
    const content = { kind, n, label: `${kind}, v ${v}` };
    if (parts(await sign(by, content)).v === v) return content;
  }
  throw new Error(`no ${kind} signed with v ${v}`);
}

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
  contents = [];
  for (const kind of ["message", "typed data"] as const)
    for (const v of [27, 28] as const)
      contents.push(await withRecoveryByte(owner, kind, v));
});
after(() => anvil.stop());

/** Asks both, and says which rows differ from the expected answer. */
async function compare(
  rows: {
    label: string;
    content: Content;
    address: Address;
    signature: string;
    expected: Outcome;
  }[],
) {
  const wrong: string[] = [];
  for (const { label, content, address, signature, expected } of rows) {
    const got = {
      real: await ask(real, content, address, signature),
      fake: await ask(fake, content, address, signature),
    };
    if (got.real !== expected || got.fake !== expected)
      wrong.push(
        `${label} (${content.label}): expected ${expected}, real ${got.real}, fake ${got.fake}`,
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
  for (const content of contents) {
    const signature = await sign(owner, content);
    for (const [target, address, accepts] of targets)
      for (const [name, encode] of Object.entries(encodings))
        rows.push({
          label: `${target}, ${name}`,
          content,
          address,
          signature: encode(signature),
          expected: accepts && CANONICAL.has(name),
        });
  }
  await compare(rows);
});

test("another key's signature and a signature over other content are invalid", async () => {
  const rows = [];
  for (const content of contents)
    for (const [target, address] of [
      ["EOA", owner.address],
      ["wallet", wallet],
    ] as const) {
      rows.push({
        label: `${target}, signed by another key`,
        content,
        address,
        signature: await sign(stranger, content),
        expected: false,
      });
      rows.push({
        label: `${target}, signed over other content`,
        content,
        address,
        signature: await sign(owner, content, true),
        expected: false,
      });
    }
  await compare(rows);
});

test("the zero address signs nothing that carries a signer", async () => {
  const rows = [];
  for (const content of contents)
    rows.push({
      label: "zero address, another signer",
      content,
      address: zeroAddress,
      signature: await sign(owner, content),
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
  for (const content of contents) {
    const signature = await sign(owner, content);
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
        ["another key", await sign(stranger, content)],
      ] as const)
        rows.push({
          label: `${target}, wrapped ${name}`,
          content,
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
  // The head is read and the code is not: nothing is known about the address yet, the zero one too.
  const noCode = viemSignatureVerifier({
    getBlockNumber: async () => 1n,
    getCode: async () => {
      throw new Error("eth_getCode failed");
    },
    call: anvil.publicClient.call,
  });
  const down = fakeSignatureVerifier();
  down.setUnavailable(true);
  for (const content of contents) {
    const signature = await sign(owner, content);
    for (const address of [owner.address, zeroAddress])
      for (const [name, encode] of Object.entries(encodings))
        for (const [which, verifier] of Object.entries({ dead, down }))
          assert.equal(
            await ask(verifier, content, address, encode(signature)),
            new SignatureCheckUnavailable().name,
            `${which}: ${address}, ${name} (${content.label})`,
          );
    assert.equal(
      await ask(noCode, content, zeroAddress, encodings["r of zero"]!("0x")),
      new SignatureCheckUnavailable().name,
      `no code read (${content.label})`,
    );
  }
});

test("an address with a bad checksum, all upper case too, is never accepted", async () => {
  const upper = (address: Address) =>
    `0x${address.slice(2).toUpperCase()}` as Address;
  const rows = [];
  for (const content of contents) {
    const signature = await sign(owner, content);
    for (const [target, address] of [
      ["EOA", upper(owner.address)],
      ["wallet", upper(wallet)],
    ] as const) {
      rows.push({
        label: `${target}, the signer's signature`,
        content,
        address,
        signature,
        expected: "SignatureCheckUnavailable",
      });
    }
    rows.push({
      label: "EOA, high s",
      content,
      address: upper(owner.address),
      signature: encodings["high s"]!(signature),
      expected: false,
    });
  }
  await compare(rows);
});

// An s of exactly n/2 is the largest one accepted. No key is asked for it: any r on the curve and
// that s recover to some address, and the pair is a valid signature of that address.
test("s at the low-half boundary", async () => {
  const r = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
  const rows = [];
  for (const content of contents)
    for (const [label, s, expected] of [
      ["s of n/2", SECP256K1_N / 2n, true],
      ["s of n/2 + 1", SECP256K1_N / 2n + 1n, false],
    ] as const) {
      const signature: Hex = `0x${word(r)}${word(s)}1b`;
      const address = await recoverAddress({
        hash:
          content.kind === "message"
            ? hashMessage(message(content.n))
            : hashTypedData(typed(BigInt(content.n))),
        signature,
      });
      rows.push({ label, content, address, signature, expected });
    }
  await compare(rows);
});

// Where the two differ on purpose, or where the fake does not model the chain. A change on either
// side turns one of these red.

// Faults of the caller, not of the chain or the signature. The real verifier reports them as an
// outage (or as invalid); the fake lets them through loudly, so that a test cannot take a bug in a
// service for an outage. The services hash and validate what they pass on, so none gets this far.
test("intended differences: what is not a check at all", async () => {
  const content = contents.find(({ kind }) => kind === "typed data")!;
  const signature = await sign(owner, content);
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

  // An address the real one cannot encode, with a signature that is not its own.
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

// For a wallet, the real one passes the signature on as it is, and some odd numbers of hex digits
// make a call that the node refuses. Every request schema wants whole bytes, so none gets this far.
test("intended difference: half a byte sent to a wallet", async () => {
  for (const content of contents)
    for (const digits of [63, 127]) {
      const signature = `0x${"1".repeat(digits)}`;
      assert.equal(
        await ask(real, content, wallet, signature),
        "SignatureCheckUnavailable",
      );
      assert.equal(await ask(fake, content, wallet, signature), false);
    }
});

// The fake does not know what is deployed: a listed wallet is a deployed one. Listing an undeployed
// one accepts what the chain cannot check yet. Only a test's own list can do that, not a service.
test("intended difference: a listed wallet that is not deployed", async () => {
  const counterfactual = counterfactualWallet(
    factory,
    owner.address,
    saltOf(2),
  );
  const listed = fakeSignatureVerifier({
    contractWallets: { [counterfactual.address]: owner.address },
  });
  const content = contents[0]!;
  const signature = await sign(owner, content);
  for (const [what, sent] of Object.entries({
    "no wrapper": signature,
    "factory data of another wallet": serializeErc6492Signature({
      address: factory,
      data: counterfactualWallet(factory, owner.address, saltOf(3)).factoryData,
      signature,
    }),
  })) {
    assert.equal(
      await ask(real, content, counterfactual.address, sent),
      false,
      what,
    );
    assert.equal(
      await ask(listed, content, counterfactual.address, sent),
      true,
      what,
    );
  }
});

// An EIP-7702 delegation gives an EOA code, and the delegate then decides, on chain too. The fake
// does not know of it: a test that wants a delegated account lists it in contractWallets.
test("intended difference: an EOA that delegates to a wallet", async () => {
  const delegated = anvil.accounts.keeper;
  const authorization = await anvil
    .wallet(delegated)
    .signAuthorization({ account: delegated, contractAddress: wallet });
  const receipt = await anvil.publicClient.waitForTransactionReceipt({
    hash: await anvil.wallet(anvil.accounts.admin).sendTransaction({
      authorizationList: [authorization],
      to: anvil.accounts.admin.address,
    }),
  });
  assert.equal(receipt.status, "success");
  for (const content of contents)
    for (const [by, realSays, fakeSays] of [
      [owner, true, false], // the delegate's owner
      [delegated, false, true], // the account's own key
    ] as const) {
      const signature = await sign(by, content);
      assert.equal(
        await ask(real, content, delegated.address, signature),
        realSays,
      );
      assert.equal(
        await ask(fake, content, delegated.address, signature),
        fakeSays,
      );
    }
});
