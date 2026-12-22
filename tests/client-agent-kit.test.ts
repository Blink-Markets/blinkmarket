import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
  hashTypedData,
  keccak256,
  type Abi,
  type AbiParameter,
  type Hex,
} from "viem";
import {
  CREATION_GROUND,
  GM_LT_V1,
  MARKET_STATE,
  OUTCOME,
  QUESTION_CLASS,
  ROLE,
  agentAbi,
  parseMarketSpec,
  marketsAbiFor,
  resolutionAbiFor,
  quoteTypedData,
  templateIdFor,
  voteCommitment,
} from "../packages/client/src/index.ts";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.ts";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.ts";

// Changing the parser's bytes changes this hash. A parser is part of a template, so the change
// must ship as a new template (a new file and a new pinned hash), never as an edit of GM_LT_V1.
const PINNED_PARSER_HASH =
  "0x0eced6cdcd4c8bf1f4a69799383467615b9eb3992e446c5e6ee4cde2f33a4f80";

const compiled = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../contracts/artifacts/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).abi as Abi;

// The same comparison as tests/protocol-abi.test.ts: every field that changes decoding or selectors.
const parameter = (p: AbiParameter): unknown => ({
  type: p.type,
  name: p.name ?? "",
  indexed: "indexed" in p && p.indexed === true,
  components: "components" in p ? p.components.map(parameter) : undefined,
});
const shape = (item: Abi[number]) =>
  item.type === "function"
    ? {
        type: item.type,
        name: item.name,
        stateMutability: item.stateMutability,
        inputs: item.inputs.map(parameter),
        outputs: item.outputs.map(parameter),
      }
    : item.type === "event" || item.type === "error"
      ? {
          type: item.type,
          name: item.name,
          inputs: item.inputs.map(parameter),
        }
      : assert.fail("unexpected ABI item " + item.type);
const keyOf = (item: Abi[number]) =>
  item.type + " " + ("name" in item ? item.name : "");

const artifacts: Record<keyof typeof agentAbi, string> = {
  registry: "BlinkRegistry",
  jurors: "BlinkJurors",
  markets: "BlinkMarkets",
  resolution: "BlinkResolution",
  faucet: "BlinkFaucet",
  usd: "BlinkTestUSD",
  vault: "MockYieldVault",
  platformToken: "BlinkToken",
  anchor: "BlinkAnchor",
};

// agentAbi describes the live p2-alpha-1 deployment: every contract it names is compared with the
// frozen ABI (what is deployed). Only the vault, which p2-alpha-1 does not have, is compared with
// its compiled artifact.
const frozenSlots: Partial<Record<keyof typeof agentAbi, Abi>> = {
  registry: p2Alpha1Abi.registry,
  jurors: p2Alpha1Abi.jurors,
  markets: p2Alpha1Abi.markets,
  resolution: p2Alpha1Abi.resolution,
  faucet: p2Alpha1Abi.faucet,
  usd: p2Alpha1Abi.busd,
  platformToken: p2Alpha1Abi.token,
  anchor: p2Alpha1Abi.anchor,
};

test("agentAbi matches the frozen p2-alpha-1 ABIs and the compiled vault artifact", () => {
  for (const [key, artifact] of Object.entries(artifacts)) {
    const source =
      frozenSlots[key as keyof typeof agentAbi] ?? compiled(artifact);
    const generated = new Map(source.map((i) => [keyOf(i), i]));
    const own = agentAbi[key as keyof typeof agentAbi] as Abi;
    assert.ok(own.length > 0, key);
    assert.equal(new Set(own.map(keyOf)).size, own.length, `${key}: no duplicates`);
    for (const item of own) {
      const match = generated.get(keyOf(item));
      assert.ok(match, `${key}: ${keyOf(item)} exists in ${artifact}`);
      assert.deepEqual(shape(item), shape(match), `${key}: ${keyOf(item)}`);
    }
  }
});

test("resolutionAbiFor and marketsAbiFor follow the deployment: frozen for p2-alpha-1, compiled for the current generation", () => {
  const pinned = (abiHash: string) => ({ contracts: { BlinkResolution: { abiHash } } });
  const live = pinned("0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e");
  const current = pinned(`0x${"01".repeat(32)}`);
  for (const [own, source] of [
    [resolutionAbiFor(live), p2Alpha1Abi.resolution as Abi],
    [resolutionAbiFor(current), compiled("BlinkResolution")],
    [marketsAbiFor(live), p2Alpha1Abi.markets as Abi],
    [marketsAbiFor(current), compiled("BlinkMarkets")],
  ] as const) {
    const generated = new Map(source.map((i) => [keyOf(i), i]));
    assert.equal(new Set(own.map(keyOf)).size, own.length, "no duplicates");
    for (const item of own) {
      const match = generated.get(keyOf(item));
      assert.ok(match, `${keyOf(item)} exists`);
      // The slice reads the getMarket and MarketOpened that p2-alpha-1 has: a prefix of the current ones.
      if (["getMarket", "MarketOpened"].includes("name" in item ? item.name! : "")) continue;
      assert.deepEqual(shape(item), shape(match), keyOf(item));
    }
  }
});

test("a current-generation getMarket return decodes through agentAbi with every field in place", () => {
  const market = {
    creator: "0x00000000000000000000000000000000000000a1",
    cls: 1,
    state: 2,
    finalOutcome: 0,
    replay: true,
    creationChallenged: false,
    feesDistributed: true,
    templateId: `0x${"11".repeat(32)}`,
    specHash: `0x${"22".repeat(32)}`,
    openAt: 1_700_000_001n,
    closeAt: 1_700_000_002n,
    proposalDeadline: 1_700_000_003n,
    hardDeadline: 1_700_000_004n,
    maxPairs: 5_000n,
    totalMintedPairs: 1_234n,
    escrowMicros: 7_654_321n,
    creationBond: 25_000_000n,
    createdAt: 1_699_999_999n,
  };
  const data = encodeFunctionResult({
    abi: protocolAbi.markets,
    functionName: "getMarket",
    result: market,
  } as never);
  // The p2-alpha-1 tuple must be an exact prefix of the current one, so agentAbi still reads
  // a new-generation market: the one trailing word is ignored.
  const read = decodeFunctionResult({
    abi: agentAbi.markets,
    functionName: "getMarket",
    data,
  }) as Record<string, unknown>;
  const { createdAt: _createdAt, ...expected } = market;
  for (const [key, value] of Object.entries(expected))
    assert.equal(
      typeof value === "string" ? String(read[key]).toLowerCase() : read[key],
      value,
      key,
    );
});

test("agentAbi lists what the role steps and the agent reads need", () => {
  const names = (key: keyof typeof agentAbi) =>
    new Set((agentAbi[key] as Abi).map(keyOf));
  const needs: Record<string, string[]> = {
    registry: ["register", "joinRole", "hasRole", "isRegistered", "creditOf"],
    jurors: ["stake", "requestUnstake", "withdrawUnstaked", "slashableStake"],
    markets: [
      "registerTemplate",
      "createMarket",
      "open",
      "depositMaker",
      "withdrawMaker",
      "cancelQuote",
      "fillQuote",
      "redeem",
      "distributeFees",
      "getMarket",
      "getPosition",
    ],
    resolution: [
      "propose",
      "challengeCreation",
      "challengeResult",
      "commitVote",
      "revealVote",
      "settleRound",
      "settleVote",
      "appeal",
      "finalizeDispute",
      "finalizeUnchallenged",
      "finalizeTimeout",
      "getDispute",
    ],
    faucet: ["claim"],
    usd: ["approve", "balanceOf", "allowance"],
    vault: ["previewMint", "deposit"],
    platformToken: ["approve", "balanceOf", "allowance"],
    anchor: ["anchoredAt"],
  };
  for (const [key, functions] of Object.entries(needs))
    for (const fn of functions)
      assert.ok(
        names(key as keyof typeof agentAbi).has(`function ${fn}`),
        `${key}.${fn}`,
      );
});

// The enum blocks of BlinkTypes.sol, name by name in declaration order.
const solidityEnum = (name: string): Record<string, number> => {
  const source = readFileSync(
    new URL("../contracts/src/protocol/BlinkTypes.sol", import.meta.url),
    "utf8",
  );
  const block = new RegExp(`enum ${name}\\s*\\{([^}]*)\\}`).exec(source);
  assert.ok(block, `enum ${name} in BlinkTypes.sol`);
  return Object.fromEntries(
    block[1]!
      .split(",")
      .map((member) => member.trim())
      .filter(Boolean)
      .map((member, index) => [member, index]),
  );
};

test("enums match the Solidity sources", () => {
  // TAKER and FORECASTER are the names p2-alpha-1 gives numbers 2 and 3; the current contracts retired 3.
  const { TAKER, FORECASTER, ...current } = ROLE;
  assert.deepEqual({ ...current, RETIRED: FORECASTER }, solidityEnum("Role"));
  assert.equal(TAKER, ROLE.TRADER);
  assert.deepEqual({ ...QUESTION_CLASS }, solidityEnum("QuestionClass"));
  assert.deepEqual({ ...MARKET_STATE }, solidityEnum("MarketState"));
  assert.deepEqual({ ...OUTCOME }, solidityEnum("Outcome"));
});

test("CREATION_GROUND follows the spec order and fits the contract's bound", () => {
  assert.deepEqual(
    { ...CREATION_GROUND },
    { WRONG_CLASS: 0, AMBIGUOUS: 1, MANIPULABLE: 2 },
  );
  const source = readFileSync(
    new URL("../contracts/src/protocol/BlinkResolution.sol", import.meta.url),
    "utf8",
  );
  assert.match(source, /if \(ground >= 3\) revert UnknownGround/);
});

test("GM_LT_V1 parserHash pins the parser bytes", () => {
  const bytes = readFileSync(
    new URL("../packages/client/src/templates/gm-lt-v1.ts", import.meta.url),
  );
  assert.equal(
    keccak256(bytes),
    GM_LT_V1.parserHash,
    "templates/gm-lt-v1.ts changed: the parser is part of the template, so a change means a NEW template (new file, new parserHash, new templateId), not an edit of GM_LT_V1",
  );
  assert.equal(GM_LT_V1.parserHash, PINNED_PARSER_HASH);
  assert.equal(GM_LT_V1.uri, `/v1/content/${PINNED_PARSER_HASH}`);
  assert.equal(GM_LT_V1.cls, QUESTION_CLASS.A_COMPUTABLE);
});

test("GM_LT_V1 templateId equals templateIdFor(cls, parserHash, uri)", () => {
  assert.equal(
    GM_LT_V1.templateId,
    templateIdFor(GM_LT_V1.cls, GM_LT_V1.parserHash, GM_LT_V1.uri),
  );
  const register = (agentAbi.markets as Abi).find(
    (i) => i.type === "function" && i.name === "registerTemplate",
  );
  assert.ok(register && register.type === "function");
  // registerTemplate(cls, parserHash, uri) derives its id from the same three values.
  assert.equal(
    GM_LT_V1.templateId,
    keccak256(
      encodeAbiParameters(register.inputs, [
        GM_LT_V1.cls,
        GM_LT_V1.parserHash,
        GM_LT_V1.uri,
      ]),
    ),
  );
});

test("voteCommitment encodes the reveal tuple", () => {
  const reveal = (agentAbi.resolution as Abi).find(
    (i) => i.type === "function" && i.name === "revealVote",
  );
  assert.ok(reveal && reveal.type === "function");
  const [disputeId, choice, salt] = reveal.inputs;
  const input = {
    disputeId: 7n,
    round: 2n,
    juror: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Hex,
    choice: 1,
    salt: ("0x" + "ab".repeat(32)) as Hex,
  };
  assert.equal(
    voteCommitment(input),
    keccak256(
      encodeAbiParameters(
        [
          disputeId!,
          { type: "uint256", name: "round" },
          { type: "address", name: "juror" },
          choice!,
          salt!,
        ],
        [input.disputeId, input.round, input.juror, input.choice, input.salt],
      ),
    ),
  );
  assert.notEqual(
    voteCommitment({ ...input, choice: 0 }),
    voteCommitment(input),
  );
});

test("quoteTypedData is the typed data the BlinkMarkets of the deployment hashes", () => {
  // p2-alpha-1 is deployed: its string is written out, because its source is no longer the current one.
  const live = "Quote(uint256 marketId,bytes32 specHash,address maker,address taker,uint8 side,uint64 quantity,uint16 priceBps,uint64 validAfter,uint64 expiresAt,uint256 nonce,uint256 epoch)";
  const current = readFileSync("contracts/src/protocol/BlinkMarkets.sol", "utf8").match(/QUOTE_TYPEHASH = keccak256\(\s*"([^"]+)"/)![1]!;
  quoteHashes("0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e", "0.2", live, {});
  quoteHashes(`0x${"01".repeat(32)}`, "0.3", current, { action: "1", minCost: "7" });
});

function quoteHashes(abiHash: string, version: string, typeString: string, exit: { action?: "1"; minCost?: string }) {
  const quote = {
    marketId: "3",
    specHash: ("0x" + "11".repeat(32)) as Hex,
    maker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Hex,
    taker: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Hex,
    side: "1" as const,
    quantity: "10",
    priceBps: "6000",
    validAfter: "100",
    expiresAt: "200",
    nonce: "5",
    epoch: "0",
    ...exit,
  };
  const markets = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
  const typed = quoteTypedData(quote, { generation: { markets }, contracts: { BlinkResolution: { abiHash } } } as never);
  assert.deepEqual(typed.domain, {
    name: "Blink RFQ",
    version,
    chainId: 84532,
    verifyingContract: markets,
  });
  // The expected digest is built by hand from the contract's own typehash string, so a changed
  // field, order or type on either side fails here.
  const fields = typeString.slice("Quote(".length, -1).split(",").map((f) => f.split(" "));
  const text = (s: string) => keccak256(new TextEncoder().encode(s));
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [
        text("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        text("Blink RFQ"),
        text(version),
        84532n,
        markets,
      ],
    ),
  );
  const structHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, ...fields.map(([type]) => ({ type: type! }))],
      [
        text(typeString),
        ...fields.map(([type, name]) => {
          const value = quote[name as keyof typeof quote];
          assert.ok(value !== undefined, name);
          return type!.startsWith("uint") ? BigInt(value) : value;
        }),
      ],
    ),
  );
  assert.equal(
    hashTypedData(typed),
    keccak256(`0x1901${domainSeparator.slice(2)}${structHash.slice(2)}`),
  );
}

test("the client re-exports the spec parser so agents never import schemas", () => {
  assert.equal(typeof parseMarketSpec, "function");
});
