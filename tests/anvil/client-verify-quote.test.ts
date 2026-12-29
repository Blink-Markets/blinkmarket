import assert from "node:assert/strict";
import { test } from "node:test";
import {
  concatHex,
  hashTypedData,
  numberToHex,
  serializeErc6492Signature,
  serializeErc8010Signature,
  zeroAddress,
  type Hex,
} from "viem";
import {
  QuoteVerificationError,
  quoteTypedData,
  verifySignedQuote,
  type QuoteVerificationContext,
} from "../../packages/client/src/index.ts";
import { startAnvil } from "../helpers/anvil.ts";
import { contractWalletArtifacts } from "../helpers/contract-wallet.ts";
import { hash, protocolManifest } from "../helpers/protocol-index.ts";
import { slowLoop } from "../helpers/slow-loop.ts";
import { UNIT_6 } from "../helpers/units.ts";

test("a real node's yes for the zero address is not a maker's signature", async () => {
  const anvil = await startAnvil();
  try {
    const deployment = protocolManifest("client-verify-anvil");
    const taker = anvil.accounts.taker.address;
    const quote = {
      marketId: "1",
      specHash: hash(77),
      maker: zeroAddress,
      taker,
      side: "0" as const,
      quantity: "10",
      priceBps: "4000",
      validAfter: "1000",
      expiresAt: "1030",
      nonce: "7",
      epoch: "0",
    };
    // r = 0 and s = 1: nothing recovers it, and ecrecover answers zero.
    const signature = `0x${"00".repeat(32)}${"00".repeat(31)}011b` as Hex;
    // viem refuses the zero address by itself. The verifier must not depend on that.
    assert.equal(
      await anvil.publicClient.verifyTypedData({
        address: zeroAddress,
        ...quoteTypedData(quote, deployment),
        signature,
      }),
      false,
    );
    const context: QuoteVerificationContext = {
      publicClient: anvil.publicClient,
      deployment,
      unit: UNIT_6,
      market: { marketId: "1", specHash: hash(77), closeAt: 2000 },
      rfq: { marketId: "1", side: "YES", quantity: "10", taker },
      now: 1010n,
      feeBps: 100,
    };
    // The node as it is, and a client that answers yes, as viem did before it had its own check.
    const yes: QuoteVerificationContext["publicClient"] = {
      ...anvil.publicClient,
      verifyTypedData: async () => true,
    };
    for (const publicClient of [anvil.publicClient, yes])
      await assert.rejects(
        verifySignedQuote(quote, signature, { ...context, publicClient }),
        (error: unknown) =>
          error instanceof QuoteVerificationError && error.code === "SIGNATURE_INVALID",
      );
  } finally {
    await anvil.stop();
  }
});

test("a deployed wallet's signature in an ERC-6492 wrapper is refused, as fillQuote would", async () => {
  const anvil = await startAnvil();
  try {
    const { accounts } = anvil;
    const { wallet } = contractWalletArtifacts();
    const receipt = await anvil.publicClient.waitForTransactionReceipt({
      hash: await anvil
        .wallet(accounts.admin)
        .deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [accounts.trader.address] }),
    });
    assert.equal(receipt.status, "success");
    const deployment = protocolManifest("client-verify-anvil");
    const taker = accounts.taker.address;
    const quote = {
      marketId: "1",
      specHash: hash(77),
      maker: receipt.contractAddress!,
      taker,
      side: "0" as const,
      quantity: "10",
      priceBps: "4000",
      validAfter: "1000",
      expiresAt: "1030",
      nonce: "7",
      epoch: "0",
    };
    const context: QuoteVerificationContext = {
      publicClient: anvil.publicClient,
      deployment,
      unit: UNIT_6,
      market: { marketId: "1", specHash: hash(77), closeAt: 2000 },
      rfq: { marketId: "1", side: "YES", quantity: "10", taker },
      now: 1010n,
      feeBps: 100,
    };
    const signature = await accounts.trader.signTypedData(quoteTypedData(quote, deployment));
    assert.ok(await verifySignedQuote(quote, signature, context));
    const wrapped = serializeErc6492Signature({ address: accounts.admin.address, data: "0x", signature });
    // The premise: viem against the node takes the wrapper as the wallet's signature.
    assert.equal(
      await anvil.publicClient.verifyTypedData({
        address: quote.maker,
        ...quoteTypedData(quote, deployment),
        signature: wrapped,
      }),
      true,
    );
    await assert.rejects(
      verifySignedQuote(quote, wrapped, context),
      (error: unknown) =>
        error instanceof QuoteVerificationError && error.code === "SIGNATURE_INVALID",
    );
  } finally {
    await anvil.stop();
  }
});

const MAGIC_8010 = `0x${"8010".repeat(16)}` as const;

/** A deployed MockErc1271Wallet owned by `trader`, and what one quote of `maker` gets from both judges. */
async function walletStack() {
  const anvil = await startAnvil();
  try {
    const { accounts, publicClient } = anvil;
    const { wallet } = contractWalletArtifacts();
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await anvil
        .wallet(accounts.admin)
        .deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [accounts.trader.address] }),
    });
    assert.equal(receipt.status, "success");
    const deployment = protocolManifest("client-verify-anvil");
    const taker = accounts.taker.address;
    const quoteOf = (maker: Hex) => ({
      marketId: "1",
      specHash: hash(77),
      maker,
      taker,
      side: "0" as const,
      quantity: "10",
      priceBps: "4000",
      validAfter: "1000",
      expiresAt: "1030",
      nonce: "7",
      epoch: "0",
    });
    const context: QuoteVerificationContext = {
      publicClient,
      deployment,
      unit: UNIT_6,
      market: { marketId: "1", specHash: hash(77), closeAt: 2000 },
      rfq: { marketId: "1", side: "YES", quantity: "10", taker },
      now: 1010n,
      feeBps: 100,
    };
    /** fillQuote's `SignatureChecker` asks a maker with code exactly this, with the raw bytes. */
    const chainAccepts = (maker: Hex, signature: Hex) =>
      publicClient
        .readContract({
          address: maker,
          abi: wallet.abi,
          functionName: "isValidSignature",
          args: [hashTypedData(quoteTypedData(quoteOf(maker), deployment)), signature],
        })
        .then(
          (magic) => magic === "0x1626ba7e",
          () => false,
        );
    /** The client agrees with the chain, and says no with its own error. */
    const agrees = async (accepted: boolean, maker: Hex, signature: Hex) => {
      assert.equal(await chainAccepts(maker, signature), accepted, "the chain");
      const verified = verifySignedQuote(quoteOf(maker), signature, context);
      if (accepted) assert.ok(await verified);
      else
        await assert.rejects(
          verified,
          (error: unknown) =>
            error instanceof QuoteVerificationError && error.code === "SIGNATURE_INVALID",
        );
    };
    const sign = (signer: typeof accounts.trader, maker: Hex) =>
      signer.signTypedData(quoteTypedData(quoteOf(maker), deployment));
    return { anvil, address: receipt.contractAddress!, agrees, sign };
  } catch (error) {
    await anvil.stop();
    throw error;
  }
}

test("a wallet maker's signature with the ERC-8010 suffix is refused, as fillQuote would", async () => {
  const { anvil, address, agrees, sign } = await walletStack();
  try {
    const good = await sign(anvil.accounts.trader, address);
    await agrees(true, address, good);
    await agrees(false, address, MAGIC_8010);
    await agrees(false, address, concatHex([good, MAGIC_8010]));
    await agrees(false, address, concatHex([MAGIC_8010, good]));
  } finally {
    await anvil.stop();
  }
});

test("a maker with an EIP-7702 delegation cannot pass an ERC-8010 wrapper the chain refuses", async () => {
  const { anvil, address, agrees, sign } = await walletStack();
  try {
    const { accounts, publicClient } = anvil;
    const maker = accounts.maker.address;
    const authorization = await anvil
      .wallet(accounts.maker)
      .signAuthorization({ account: accounts.maker, contractAddress: address });
    const mined = async (hash: Hex) =>
      assert.equal((await publicClient.waitForTransactionReceipt({ hash })).status, "success");
    await mined(
      await anvil
        .wallet(accounts.admin)
        .sendTransaction({ authorizationList: [authorization], to: accounts.admin.address }),
    );
    assert.equal(await publicClient.getCode({ address: maker }), concatHex(["0xef0100", address]));
    // The delegated code takes the signature of its owner, `trader`.
    const owners = await sign(accounts.trader, maker);
    await agrees(true, maker, owners);
    const wrapped = serializeErc8010Signature({
      authorization: {
        address,
        chainId: authorization.chainId,
        nonce: authorization.nonce,
        r: authorization.r,
        s: authorization.s,
        yParity: authorization.yParity!,
      },
      signature: owners,
    });
    await agrees(false, maker, wrapped);
  } finally {
    await anvil.stop();
  }
});

// A node runs `eth_call` at its own cap unless told otherwise, and a maker's code would spend all of
// it: the request would time out, which is not a refused quote.
test("a maker's code gets a bounded amount of gas, whatever the node would give", async () => {
  const anvil = await startAnvil();
  try {
    const { publicClient, accounts } = anvil;
    const rpc = (method: string, params: unknown[]) => publicClient.request({ method, params } as never);
    await rpc("evm_setBlockGasLimit", [numberToHex(550_000_000)]);
    await anvil.mine();
    const deployment = protocolManifest("client-verify-anvil");
    const maker = `0x${"c0de".repeat(10)}` as Hex;
    const quote = {
      marketId: "1",
      specHash: hash(77),
      maker,
      taker: accounts.taker.address,
      side: "0" as const,
      quantity: "10",
      priceBps: "4000",
      validAfter: "1000",
      expiresAt: "1030",
      nonce: "7",
      epoch: "0",
    };
    const context: QuoteVerificationContext = {
      publicClient,
      deployment,
      unit: UNIT_6,
      market: { marketId: "1", specHash: hash(77), closeAt: 2000 },
      rfq: { marketId: "1", side: "YES", quantity: "10", taker: accounts.taker.address },
      now: 1010n,
      feeBps: 100,
    };
    // Accepts only with more than 2^24 gas left, which no transaction can give it: MAGIC if 2^24 < GAS.
    const beyondATransaction = "0x5a630100000010631626ba7e60e01b025f5260205ff3" as Hex;
    for (const code of [beyondATransaction, slowLoop()]) {
      await rpc("anvil_setCode", [maker, code]);
      await assert.rejects(
        verifySignedQuote(quote, "0x1234", context),
        (error: unknown) => error instanceof QuoteVerificationError && error.code === "SIGNATURE_INVALID",
      );
    }
    // The premise: the node does give that much when asked to.
    await rpc("anvil_setCode", [maker, beyondATransaction]);
    const answer = await publicClient.call({ to: maker, gas: 100_000_000n });
    assert.equal(answer.data, `0x1626ba7e${"00".repeat(28)}`);
  } finally {
    await anvil.stop();
  }
});
