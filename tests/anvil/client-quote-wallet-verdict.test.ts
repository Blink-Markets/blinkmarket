import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BaseError,
  ContractFunctionRevertedError,
  concatHex,
  hashTypedData,
  numberToHex,
  parseSignature,
  serializeCompactSignature,
  serializeErc6492Signature,
  serializeErc8010Signature,
  signatureToCompactSignature,
  size,
  type Address,
  type Hex,
} from "viem";
import {
  QuoteVerificationError,
  collateralOf,
  minTakerFeeOf,
  quoteTypedData,
  verifySignedQuote,
  type QuoteVerificationContext,
} from "../../packages/client/src/index.ts";
import type { QuoteFields } from "../../packages/schemas/src/index.ts";
import { contractWalletArtifacts } from "../helpers/contract-wallet.ts";
import { protocolAbi, quoteStruct, startRfqStack } from "../helpers/rfq-stack.ts";

// The client's verdict on a signature against that of a simulated real `fillQuote`, for every maker
// code and signature form below. The maker is one registered account whose code is swapped per row,
// so that `fillQuote` reaches its signature check.

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const MAGIC = "1626ba7e";
const word = (head: string) => head.padEnd(64, "0");
/** MSTORE(0, `head` left-aligned). */
const store = (head: string) => `7f${word(head)}5f52`;
const ret = (size: number) => `61${size.toString(16).padStart(4, "0")}5ff3`;
const BOMB = "100000";
/** Answers the magic value when `condition` leaves 1, a zero word when it leaves 0. */
const answersMagicIf = (condition: string) => `${condition}63${MAGIC}60e01b025f5260205ff3`;
/** Loops until less than 2,300,000 gas is left: the 1 MiB answer that follows then costs almost all of it. */
const burn = "5b5a62231860106000" + "57";

/** Who the chain lets sign for the maker: nobody, its key, the wallet's owner or anything at all. */
type Takes = "nothing" | "own key" | "owner" | "anything" | "whole words only";

function makers(ownerWallet: Hex, ownerAddress: Address, markets: Address) {
  const code = (hex: string) => `0x${hex}` as Hex;
  const delegation = (to: Address) => concatHex(["0xef0100", to]);
  return [
    ["no code", undefined, "own key"],
    ["wallet that accepts its owner", ownerWallet, "owner"],
    ["answers 0xffffffff", code(store("ffffffff") + ret(32)), "nothing"],
    ["answers a zero word", code(ret(32)), "nothing"],
    ["reverts with empty data", code("5f5ffd"), "nothing"],
    ["reverts with a custom error", code(store("deadbeef") + "60045ffd"), "nothing"],
    ["invalid opcode", code("fe"), "nothing"],
    ["out of gas", code("5b5f56"), "nothing"],
    ["bad jump", code("60ff56"), "nothing"],
    ["empty answer", code("00"), "nothing"],
    ["returns 1 byte", code(store(MAGIC) + ret(1)), "nothing"],
    ["returns 4 bytes", code(store(MAGIC) + ret(4)), "nothing"],
    ["returns 31 bytes", code(store(MAGIC) + ret(31)), "nothing"],
    ["magic and a dirty byte", code(store(MAGIC + "00".repeat(27) + "01") + ret(32)), "nothing"],
    // The word a wallet that accepts answers, but as the data of a REVERT.
    ["reverts with the magic value", code(store(MAGIC) + "60205ffd"), "nothing"],
    // fillQuote sends 100 bytes and the signature as it is, with no padding to a whole word.
    ["wants calldata as fillQuote sends it", code(answersMagicIf("60443560640136" + "14")), "anything"],
    ["wants calldata padded to a word", code(answersMagicIf("604435601f01601f19166064013614")), "whole words only"],
    ["accepts all, 32 bytes", code(store(MAGIC) + ret(32)), "anything"],
    ["accepts all, 33 bytes", code(store(MAGIC) + ret(33)), "anything"],
    ["accepts all, 64 bytes", code(store(MAGIC) + ret(64)), "anything"],
    ["accepts all, 4096 bytes", code(store(MAGIC) + ret(4096)), "anything"],
    ["7702 to the owner wallet", delegation(ownerAddress), "owner"],
    ["7702 to a wallet that refuses", delegation(`0x${"00".repeat(18)}0bad`), "nothing"],
    // The answer is 1 MiB and leaves almost no gas. The chain copies one word of it.
    ["burns gas, reverts with 1 MiB", code(`${burn}62${BOMB}5ffd`), "nothing"],
    ["burns gas, accepts with 1 MiB", code(`${burn}${store(MAGIC)}62${BOMB}5ff3`), "anything"],
    // Takes the question only from BlinkMarkets, which no check off the chain can pose as.
    [
      "accepts only BlinkMarkets as caller",
      code(`3373${markets.slice(2)}14` + `63${MAGIC}60e01b02` + "5f52" + ret(32)),
      "anything",
    ],
  ] satisfies [string, Hex | undefined, Takes][];
}

/** The forms the client refuses by rule, even where the maker's code would take the raw bytes. */
const WRAPPED = ["6492 of own", "6492 of owner", "bare 8010", "8010 wrapper"];

test(
  "verifySignedQuote and fillQuote agree on every maker code and signature form",
  { timeout: 600_000 },
  async (t) => {
    const stack = await startRfqStack();
    try {
      const { anvil, d, markets, mread } = stack;
      const { publicClient, accounts } = anvil;
      await stack.onboard("admin", 0);
      await stack.onboard("maker", 1);
      await stack.onboard("taker", 2);
      await stack.depositMaker("maker", 100n * collateralOf(d).unit);
      await stack.stakeJurors();
      const market = await stack.createOpenMarket();
      await stack.stopSync();

      const { wallet } = contractWalletArtifacts();
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: await anvil
          .wallet(accounts.admin)
          .deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [accounts.trader.address] }),
      });
      const ownerAddress = receipt.contractAddress!;
      const ownerWallet = (await publicClient.getCode({ address: ownerAddress }))!;
      const maker = accounts.maker.address;
      const taker = accounts.taker.address.toLowerCase();

      // A quote whose signature by the maker's own key has v = 27, and one with v = 28. Byte 27 of
      // each digest is zero: the check writes the answer over its own calldata, where that byte is
      // the 32nd, so a 31-byte answer of the magic value leaves the very word a full answer has.
      // Only the length tells the two apart.
      const base = await stack.quoteFor(market, maker, accounts.taker.address);
      const quotes = new Map<string, { quote: QuoteFields; own: Hex }>();
      for (let n = 0; quotes.size < 2; n++) {
        const quote = { ...base, nonce: String(n + 1) };
        if (hashTypedData(quoteTypedData(quote, d)).slice(56, 58) !== "00") continue;
        const own = await stack.sign(accounts.maker, quote);
        quotes.set(own.slice(-2), { quote, own });
      }
      const at27 = quotes.get("1b")!;
      const at28 = quotes.get("1c")!;
      const owner = await stack.sign(accounts.trader, at27.quote);
      const { s, v } = { s: BigInt(`0x${at27.own.slice(66, 130)}`), v: at27.own.slice(130) };
      const highS = `${at27.own.slice(0, 66)}${numberToHex(SECP256K1_N - s, { size: 32 }).slice(2)}${v === "1b" ? "1c" : "1b"}` as Hex;
      const wrap6492 = (signature: Hex) =>
        serializeErc6492Signature({ address: accounts.admin.address, data: "0x1234", signature });
      const authorization = await anvil
        .wallet(accounts.admin)
        .signAuthorization({ account: accounts.admin, contractAddress: ownerAddress });
      const MAGIC_8010 = `0x${"8010".repeat(16)}` as Hex;
      const signatures: [string, Hex, QuoteFields][] = [
        ["own v27", at27.own, at27.quote],
        ["own v28", at28.own, at28.quote],
        ["own v as 0/1", `${at27.own.slice(0, 130)}00` as Hex, at27.quote],
        ["own high s", highS, at27.quote],
        ["owner", owner, at27.quote],
        ["another key", await stack.sign(accounts.proposer, at27.quote), at27.quote],
        ["64-byte compact", serializeCompactSignature(signatureToCompactSignature(parseSignature(at27.own))), at27.quote],
        ["65 zero bytes", `0x${"00".repeat(65)}`, at27.quote],
        ["own and a byte", `${at27.own}00`, at27.quote],
        ["1 byte", "0x01", at27.quote],
        ["empty", "0x", at27.quote],
        // The longest signature the relay stores, the longest a node runs the check with, and one more.
        ["8192 bytes", `0x${"11".repeat(8192)}`, at27.quote],
        ["48972 bytes", `0x${"11".repeat(48_972)}`, at27.quote],
        ["48973 bytes", `0x${"11".repeat(48_973)}`, at27.quote],
        ["6492 of own", wrap6492(at27.own), at27.quote],
        ["6492 of owner", wrap6492(owner), at27.quote],
        ["bare 8010", MAGIC_8010, at27.quote],
        [
          "8010 wrapper",
          serializeErc8010Signature({
            authorization: {
              address: ownerAddress,
              chainId: authorization.chainId,
              nonce: authorization.nonce,
              r: authorization.r,
              s: authorization.s,
              yParity: authorization.yParity!,
            },
            signature: owner,
          }),
          at27.quote,
        ],
      ];

      const context: QuoteVerificationContext = {
        publicClient,
        deployment: d,
        unit: collateralOf(d).unit,
        market: {
          marketId: String(market.marketId),
          specHash: market.specHash,
          closeAt: Number(market.closeAt),
        },
        rfq: { marketId: String(market.marketId), side: "YES", quantity: "5", taker },
        now: (await publicClient.getBlock()).timestamp,
        feeBps: Number(d.params.feeBps),
        minTakerFee: minTakerFeeOf(d.params),
      };
      assert.equal(await mread("makerEpoch", [maker]), 0n);

      const chainSays = async (quote: QuoteFields, signature: Hex, gas?: bigint) => {
        try {
          await publicClient.simulateContract({
            account: accounts.taker,
            address: markets,
            abi: protocolAbi.markets,
            functionName: "fillQuote",
            args: [quoteStruct(quote), signature],
            ...(gas === undefined ? {} : { gas }),
          });
          return true;
        } catch (error) {
          const revert = (error as BaseError).walk((e) => e instanceof ContractFunctionRevertedError);
          if ((revert as ContractFunctionRevertedError | null)?.data?.errorName === "InvalidSignature")
            return false;
          throw error;
        }
      };
      const clientSays = async (quote: QuoteFields, signature: Hex) => {
        try {
          await verifySignedQuote(quote, signature, context);
          return "accepted";
        } catch (error) {
          if (error instanceof QuoteVerificationError) return error.code;
          return `threw ${(error as Error).name}: ${(error as BaseError).shortMessage ?? (error as Error).message}`;
        }
      };
      const takenBy = (takes: Takes, name: string, signature: Hex) =>
        takes === "anything" ||
        (takes === "whole words only" && size(signature) % 32 === 0) ||
        (takes === "own key" && (name === "own v27" || name === "own v28")) ||
        (takes === "owner" && name === "owner");

      const wrong: string[] = [];
      t.diagnostic(`columns: ${signatures.map(([name], i) => `${i + 1} ${name}`).join(", ")}`);
      t.diagnostic("cells: A both accept, . both refuse, c client accepts and chain refuses, r client refuses and chain accepts, ! other error");
      for (const [label, code, takes] of makers(ownerWallet, ownerAddress, markets)) {
        await publicClient.request({ method: "anvil_setCode" as never, params: [maker, code ?? "0x"] as never });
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
      await stack.close();
    }
  },
);
