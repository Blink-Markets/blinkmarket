import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { protocolAbi } from "../packages/adapters/src/protocol-abi.js";

// The contracts only p2-alpha-1 has. Its ABIs are frozen in protocol-abi-p2-alpha-1.ts.
const HOUSE = /BlinkToken|FixedPriceSource|IBlinkPriceSource|BlinkFaucet|BlinkTestUSD|BlinkGovernor/;

const files = (dir: string, extension: RegExp): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (["node_modules", "artifacts", "dist", "out", ".next"].includes(entry.name)) return [];
    if (entry.isDirectory()) return files(path, extension);
    return extension.test(entry.name) ? [path] : [];
  });

test("no house contract is left in contracts/src, the deployer or the current ABI module", () => {
  const sources = [
    ...files("contracts/src", /\.sol$/),
    "packages/adapters/src/protocol-deployer.ts",
    "packages/adapters/src/protocol-abi.ts",
  ];
  assert.ok(sources.length > 10);
  for (const path of sources) assert.doesNotMatch(readFileSync(path, "utf8"), HOUSE, path);
  assert.deepEqual(Object.keys(protocolAbi), ["registry", "jurors", "markets", "resolution", "anchor"]);
});

// A manifest selects its ABIs with protocolAbiFor: the current module is not the ABI of a deployed shared contract.
test("no module reads the current ABI of a shared contract", () => {
  const modules = ["packages", "apps", "scripts", "examples"].flatMap((dir) => files(dir, /\.(ts|tsx|mjs)$/));
  assert.ok(modules.includes("packages/adapters/src/protocol-deployer.ts"));
  for (const path of modules)
    assert.doesNotMatch(readFileSync(path, "utf8"), /\bprotocolAbi(\.|\[["'])(faucet|busd|token|priceSource|governor|anchor)\b/, path);
});
