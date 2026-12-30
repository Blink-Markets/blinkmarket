import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Abi, AbiParameter } from "viem";
import {
  protocolAbi,
  type ProtocolContractName,
} from "../packages/adapters/src/protocol-abi.js";
import { p2Alpha1Abi } from "../packages/adapters/src/protocol-abi-p2-alpha-1.js";

const compiled = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../contracts/artifacts/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).abi as Abi;

// Compare every ABI field that changes decoding or selectors.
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

const artifacts: Record<ProtocolContractName, string> = {
  registry: "BlinkRegistry",
  jurors: "BlinkJurors",
  markets: "BlinkMarkets",
  resolution: "BlinkResolution",
  anchor: "BlinkAnchor",
};
for (const [key, artifact] of Object.entries(artifacts)) {
  test(`${key} ABI equals ${artifact} signature by signature`, () => {
    const generated = new Map(
      compiled(artifact)
        .filter(
          (item) => item.type !== "constructor" && item.type !== "receive",
        )
        .map((item) => [keyOf(item), item]),
    );
    const own = protocolAbi[key as ProtocolContractName] as Abi;
    assert.equal(
      new Set(own.map(keyOf)).size,
      own.length,
      "no duplicate or overloaded entries",
    );
    for (const item of own) {
      const match = generated.get(keyOf(item));
      assert.ok(match, `${keyOf(item)} exists in ${artifact}`);
      assert.deepEqual(shape(item), shape(match), keyOf(item));
    }
    const have = new Set(own.map(keyOf));
    const missing = [...generated.keys()].filter((k) => !have.has(k));
    // Events and errors decode logs and reverts: none may be missing anywhere.
    assert.deepEqual(
      missing.filter((k) => !k.startsWith("function ")),
      [],
    );
    assert.deepEqual(missing, []);
  });
}

test("the anchor surface P2 reads is current, and the delegation surface is p2-alpha-1's", () => {
  const names = (abi: Abi, type: string) =>
    abi.flatMap((i) => (i.type === type && "name" in i ? [i.name] : []));
  for (const fn of ["delegate", "getVotes", "balanceOf", "approve"])
    assert.ok(names(p2Alpha1Abi.token as Abi, "function").includes(fn), fn);
  assert.ok(names(p2Alpha1Abi.governor as Abi, "event").includes("SuccessorAdopted"));
  assert.deepEqual(names(protocolAbi.anchor as Abi, "event"), ["Anchored"]);
  assert.ok(names(protocolAbi.anchor as Abi, "function").includes("anchoredAt"));
});
