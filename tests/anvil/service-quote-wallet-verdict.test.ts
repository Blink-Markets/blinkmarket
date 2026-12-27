import assert from "node:assert/strict";
import { test } from "node:test";
import {
  numberToHex,
  serializeErc6492Signature,
  type BaseError,
  type Hex,
} from "viem";
import { viemSignatureVerifier } from "../../packages/adapters/src/signature-verifier.ts";
import { quoteTypedData } from "../../packages/client/src/index.ts";
import type { QuoteFields } from "../../packages/schemas/src/index.ts";
import { startAnvil } from "../helpers/anvil.ts";
import { verdictTable } from "../helpers/wallet-verdict.ts";
import { slowLoop } from "../helpers/slow-loop.ts";

// The service's verdict on a quote signature against that of the client and of a simulated real
// `fillQuote`, for every maker code and signature form of tests/helpers/wallet-verdict.ts.

const WRAPPED_6492 = ["6492 of own", "6492 of owner"];
const WANTS_UNPADDED = "wants calldata as fillQuote sends it";
const CALLER_ONLY = "accepts only BlinkMarkets as caller";
const REFUSED_BY_RULE = ["48973 bytes", "bare 8010", "8010 wrapper"];

test(
  "the service verifier, the client and fillQuote on every maker code and signature form",
  { timeout: 600_000 },
  async (t) => {
    const table = await verdictTable();
    try {
      const { stack, signatures, chainSays, clientSays, setCode } = table;
      const verifier = viemSignatureVerifier(stack.anvil.publicClient);
      const serviceSays = async (quote: QuoteFields, signature: Hex) => {
        try {
          const { valid } = await verifier.verifyTypedData({
            address: quote.maker as Hex,
            typedData: quoteTypedData(quote, stack.d),
            signature,
          });
          return valid ? "accepted" : "SIGNATURE_INVALID";
        } catch (error) {
          const cause = (error as Error).cause as BaseError | undefined;
          return `threw ${(error as Error).name}: ${cause?.shortMessage ?? cause?.message}`;
        }
      };

      const wrong: string[] = [];
      const differences: string[] = [];
      t.diagnostic(`columns: ${signatures.map(([name], i) => `${i + 1} ${name}`).join(", ")}`);
      t.diagnostic(
        "cells: chain, client, service; A accepts, . refuses, ! the check threw (chain column: fillQuote)",
      );
      for (const [label, code, takes] of table.makers) {
        await setCode(code);
        const lines = ["", "", ""];
        for (const [name, signature, quote] of signatures) {
          const chain = await chainSays(quote, signature);
          const client = await clientSays(quote, signature);
          const service = await serviceSays(quote, signature);
          const cell = (said: string) => (said === "accepted" ? "A" : said === "SIGNATURE_INVALID" ? "." : "!");
          lines[0] += chain ? "A" : ".";
          lines[1] += cell(client);
          lines[2] += cell(service);
          // The one intended difference: an ERC-6492 wrapper, which the service takes for wallet
          // proofs and forecasts (the relay refuses it before asking). viem's validator unwraps it
          // and asks the wallet with the ABI encoder's calldata, padded to a whole word. It never
          // recovers a key for a wrapper, so a maker without code takes none.
          // Against the chain, apart from what is refused by rule for a maker with code (an ERC-8010
          // suffix, a signature too long to run the check with, a code that tells callers apart),
          // so that a fault in the check the two share is noticed here too.
          const refusedByRule =
            code !== undefined && (REFUSED_BY_RULE.includes(name) || label === CALLER_ONLY);
          let expected = chain && !refusedByRule ? "accepted" : "SIGNATURE_INVALID";
          if (WRAPPED_6492.includes(name)) {
            const taken =
              code !== undefined &&
              label !== CALLER_ONLY &&
              ((takes === "anything" && label !== WANTS_UNPADDED) ||
                takes === "whole words only" ||
                (takes === "owner" && name === "6492 of owner"));
            expected = taken ? "accepted" : "SIGNATURE_INVALID";
          }
          if (service !== expected) wrong.push(`${label}, ${name}: expected ${expected}, service ${service}`);
          if (service !== client && !WRAPPED_6492.includes(name)) differences.push(`${label}, ${name}`);
        }
        t.diagnostic(`${lines[0]}  chain    ${label}`);
        t.diagnostic(`${lines[1]}  client`);
        t.diagnostic(`${lines[2]}  service`);
      }
      assert.deepEqual(differences, [], "the client and the service differ");
      assert.deepEqual(wrong, []);
    } finally {
      await table.stack.close();
    }
  },
);

// A node runs `eth_call` at its own cap unless told otherwise, and a maker's code would spend all of
// it: the request would time out, which is neither an outage nor a verdict.
test("a maker's code gets a bounded amount of gas, whatever the node would give", { timeout: 600_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const { publicClient, accounts } = anvil;
    const rpc = (method: string, params: unknown[]) => publicClient.request({ method, params } as never);
    await rpc("evm_setBlockGasLimit", [numberToHex(550_000_000)]);
    await anvil.mine();
    const maker = `0x${"c0de".repeat(10)}` as Hex;
    const verifier = viemSignatureVerifier(publicClient);
    const message = "bounded";
    const signature = await accounts.maker.signMessage({ message });
    // Accepts only with more than 2^24 gas left, which no transaction can give it: MAGIC if 2^24 < GAS.
    const beyondATransaction = "0x5a630100000010631626ba7e60e01b025f5260205ff3" as Hex;
    // The same wallet behind an ERC-6492 wrapper, which goes to viem's validator.
    const wrapped = serializeErc6492Signature({
      address: accounts.admin.address,
      data: "0x",
      signature,
    });
    for (const code of [beyondATransaction, slowLoop()]) {
      await rpc("anvil_setCode", [maker, code]);
      await anvil.mine();
      for (const sent of [signature, wrapped])
        assert.equal((await verifier.verifyMessage({ address: maker, message, signature: sent })).valid, false);
    }
    // The premise: the node does give that much when asked to.
    await rpc("anvil_setCode", [maker, beyondATransaction]);
    const answer = await publicClient.call({ to: maker, gas: 100_000_000n });
    assert.equal(answer.data, `0x1626ba7e${"00".repeat(28)}`);
  } finally {
    await anvil.stop();
  }
});

// The reproducers of issue #220, at the level of the verifier.
test("a short signature, an oversize one and the wrapped forms get a verdict", { timeout: 600_000 }, async () => {
  const anvil = await startAnvil();
  try {
    const { publicClient } = anvil;
    const rpc = (method: string, params: unknown[]) => publicClient.request({ method, params } as never);
    const maker = `0x${"c0de".repeat(10)}` as Hex;
    const verifier = viemSignatureVerifier(publicClient);
    const ask = async (signature: Hex) =>
      (await verifier.verifyMessage({ address: maker, message: "m", signature })).valid;
    // Answers the magic value to anything.
    await rpc("anvil_setCode", [maker, `0x631626ba7e60e01b5f5260205ff3`]);
    await anvil.mine();
    for (const bytes of [0, 1, 31, 32, 8192, 48_972])
      assert.equal(await ask(`0x${"11".repeat(bytes)}`), true, `${bytes} bytes`);
    assert.equal(await ask(`0x${"11".repeat(48_973)}`), false, "48,973 bytes");
    assert.equal(await ask("0x123"), false, "half a byte");
    assert.equal(await ask(`0x${"8010".repeat(16)}`), false, "bare ERC-8010 suffix");
    // ERC-6492 wrappers that no validator can decode, or that are too long to run.
    assert.equal(await ask(`0x${"6492".repeat(16)}`), false, "bare ERC-6492 suffix");
    assert.equal(await ask(`0x${"11".repeat(49_152)}${"6492".repeat(16)}`), false, "oversize ERC-6492");
    // The gas-burning wallet of the issue: 1 MiB of revert data.
    await rpc("anvil_setCode", [maker, "0x5b5a6223186010600057621000005ffd"]);
    await anvil.mine();
    assert.equal(await ask("0x1234"), false, "gas-burning revert");
  } finally {
    await anvil.stop();
  }
});
