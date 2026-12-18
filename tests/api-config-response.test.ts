import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildApi } from "../apps/api/src/server.js";
import { configResponse } from "../apps/api/src/config-response.js";
import {
  collateralOf,
  ConfigResponse,
  parseProtocolDeployment,
} from "../packages/schemas/src/index.js";
import { address, protocolManifest } from "./helpers/protocol-index.js";

// The answer the API gave before the unit belonged to the deployment, byte for byte.
const FIXED_ANSWER =
  '{"chainId":84532,"stage":"m2-markets","tradingEnabled":false,"deployment":null,' +
  '"asset":{"name":"Blink Test USD","symbol":"bUSD","decimals":6,"hasValue":false}}';
const withVault = () => ({
  ...protocolManifest(),
  collateral: { vault: address(30), asset: address(4), decimals: 18 as const, rateWad: "40000000000000000" },
});

const served = async (options: Parameters<typeof buildApi>[0]) => {
  const app = buildApi(options);
  app.log.level = "silent";
  try {
    return (await app.inject("/v1/config")).body;
  } finally {
    await app.close();
  }
};

test("GET /v1/config for p2-alpha-1 is the fixed answer, byte for byte", async () => {
  const parsed = parseProtocolDeployment(
    JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8")),
  );
  assert.ok(parsed.ok);
  const built = configResponse("m2-markets", collateralOf(parsed.manifest));
  assert.equal(JSON.stringify(built), FIXED_ANSWER);
  // The route's answer without a config is the same bytes, and so is the answer with the built one.
  assert.equal(await served({ stage: "m2-markets" }), FIXED_ANSWER);
  assert.equal(await served({ stage: "m2-markets", config: async () => built }), FIXED_ANSWER);
});

test("GET /v1/config for a vault deployment names the vault share and 18 decimals", async () => {
  const built = configResponse("m2-markets", collateralOf(withVault()));
  assert.deepEqual(built.asset, {
    name: "Blink Test USDC Vault",
    symbol: "tvUSDC",
    decimals: 18,
    hasValue: false,
  });
  const body = await served({ stage: "m2-markets", config: async () => built });
  assert.deepEqual(ConfigResponse.parse(JSON.parse(body)), built);
  assert.equal(JSON.parse(body).asset.decimals, 18);
});

test("the config schema refuses an asset that is neither bUSD nor the vault share", () => {
  const good = configResponse("m2-markets", collateralOf(withVault()));
  for (const asset of [
    { ...good.asset, decimals: 6 },
    { ...good.asset, symbol: "bUSD" },
    { name: "Blink Test USD", symbol: "bUSD", decimals: 18, hasValue: false },
    { ...good.asset, hasValue: true },
  ])
    assert.equal(ConfigResponse.safeParse({ ...good, asset }).success, false);
});

test("the OpenAPI document describes both assets of /v1/config", async () => {
  const app = buildApi({ stage: "m2-markets" });
  app.log.level = "silent";
  try {
    const openapi = (await app.inject("/openapi.json")).json();
    const schema =
      openapi.paths["/v1/config"].get.responses["200"].content["application/json"].schema;
    const assets = JSON.stringify(schema.properties.asset);
    for (const text of ["Blink Test USD", "bUSD", "Blink Test USDC Vault", "tvUSDC"])
      assert.ok(assets.includes(text), text);
    assert.ok(assets.includes("18") && assets.includes("6"));
  } finally {
    await app.close();
  }
});
