import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answersMagicIf,
  takenBy,
  verdictTable,
  WRAPPED,
} from "../helpers/wallet-verdict.ts";

// The client's verdict on a signature against that of a simulated real `fillQuote`, for every maker
// code and signature form of tests/helpers/wallet-verdict.ts.

test(
  "verifySignedQuote and fillQuote agree on every maker code and signature form",
  { timeout: 600_000 },
  async (t) => {
    const table = await verdictTable();
    try {
      const { stack, signatures, owner, at27, maker, chainSays, clientSays, setCode } = table;
      const { publicClient } = stack.anvil;
      const wrong: string[] = [];
      t.diagnostic(`columns: ${signatures.map(([name], i) => `${i + 1} ${name}`).join(", ")}`);
      t.diagnostic("cells: A both accept, . both refuse, c client accepts and chain refuses, r client refuses and chain accepts, ! other error");
      for (const [label, code, takes] of table.makers) {
        await setCode(code);
        let line = "";
        for (const [name, signature, quote] of signatures) {
          const chain = await chainSays(quote, signature);
          const client = await clientSays(quote, signature);
          if (client.startsWith("threw")) line += "!";
          else if ((client === "accepted") === chain) line += chain ? "A" : ".";
          else line += chain ? "r" : "c";
          assert.equal(chain, takenBy(takes, name, signature), `the chain: ${label}, ${name}`);
          // The intended differences: a wrapper is refused by rule, a signature too long for a node to
          // run the check with, and a code that tells callers apart, which cannot be asked as
          // BlinkMarkets off the chain.
          const refusedByRule =
            WRAPPED.includes(name) || name === "48973 bytes" || label === "accepts only BlinkMarkets as caller";
          const expected = chain && !(code && refusedByRule) ? "accepted" : "SIGNATURE_INVALID";
          if (client !== expected) wrong.push(`${label}, ${name}: expected ${expected}, client ${client}`);
        }
        t.diagnostic(`${line}  ${label}`);
      }
      assert.deepEqual(wrong, []);

      // The check gives a wallet at least as much gas as any fill can. The most a fill gives, within
      // the 16,777,216 gas one transaction may have, is found by a wallet that needs more than
      // `needed`; a wallet that needs exactly that much is then accepted here too.
      const needs = (needed: number) =>
        publicClient.request({
          method: "anvil_setCode" as never,
          params: [maker, `0x${answersMagicIf(`5a62${needed.toString(16).padStart(6, "0")}10`)}`] as never,
        });
      let [low, high] = [0, 16_777_215];
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        await needs(middle);
        if (await chainSays(at27.quote, owner, 16_777_216n)) low = middle;
        else high = middle - 1;
      }
      t.diagnostic(`a fill of 16,777,216 gas reaches the wallet with more than ${low} gas`);
      assert.ok(low > 16_000_000, `the search found ${low}`);
      await needs(low);
      assert.equal(await clientSays(at27.quote, owner), "accepted");
    } finally {
      await table.stack.close();
    }
  },
);
