import assert from "node:assert/strict";
import { test } from "node:test";
import { zeroAddress, type Hex } from "viem";
import {
  QuoteVerificationError,
  quoteTypedData,
  verifySignedQuote,
  type QuoteVerificationContext,
} from "../../packages/client/src/index.ts";
import { startAnvil } from "../helpers/anvil.ts";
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
