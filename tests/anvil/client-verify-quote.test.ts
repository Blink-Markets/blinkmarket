import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeErc6492Signature, zeroAddress, type Hex } from "viem";
import {
  QuoteVerificationError,
  quoteTypedData,
  verifySignedQuote,
  type QuoteVerificationContext,
} from "../../packages/client/src/index.ts";
import { startAnvil } from "../helpers/anvil.ts";
import { contractWalletArtifacts } from "../helpers/contract-wallet.ts";
import { hash, protocolManifest } from "../helpers/protocol-index.ts";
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
    // The premise: viem against the node takes it as the zero address's signature.
    assert.equal(
      await anvil.publicClient.verifyTypedData({
        address: zeroAddress,
        ...quoteTypedData(quote, deployment),
        signature,
      }),
      true,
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
    await assert.rejects(
      verifySignedQuote(quote, signature, context),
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
