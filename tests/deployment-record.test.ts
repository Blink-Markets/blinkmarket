import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const deploymentPage = readFileSync(
  "apps/web/content/docs/deployment.md",
  "utf8",
);

// The deployment page records the current deployment: generation p2-alpha-1 on
// Base Sepolia. The previous deployment record was removed from the page
// entirely (the historical manifest classification is covered by
// tests/deployment-manifest.test.ts), so the page pins the new addresses and
// none of the old ones.
test("deployment page records the current Base Sepolia deployment", () => {
  assert.match(deploymentPage, /Base Sepolia/);
  assert.ok(
    deploymentPage.includes("84532"),
    "deployment page is missing chain ID 84532",
  );
  assert.ok(
    deploymentPage.includes("p2-alpha-1"),
    "deployment page is missing generation p2-alpha-1",
  );

  for (const address of [
    // Shared contracts
    "0xA2ADdbA4980AeE48409f7B11f9673E9B2758989A",
    "0x69c414CDaC5F0A92C7AB1cBE3244547d70533A3b",
    "0xf96957D282Fdab337084FA028D1C831374Ac5674",
    "0x6A697aF8f208D3eE6D509Ea25B47891f2F79411B",
    "0x2DeE6f1F52b953514c9089846A6Ddf491d9e52BD",
    "0x38033f8c9cE37E735eCcECe750e849F2c9681faD",
    // Generation p2-alpha-1 contracts
    "0xfd86a52ba082263d971cdb105AC6056F4535CEed",
    "0x5D98094A1874483D9A03950f0E5b7F6813b94776",
    "0xe53a7FfbDf8A4666E57Cf3d6F501920b48078837",
    "0xE1928C068823B968360faB4089C1b1864d5b8F7F",
  ]) {
    assert.ok(
      deploymentPage.includes(address),
      `deployment page is missing ${address}`,
    );
  }

  for (const removed of [
    // The old record's two contract addresses
    "0x6A656a6576DFfB6697754E378B3f8d620c7250FC",
    "0x0936fDce1aCB72c88a786250b5454094068D41b9",
  ]) {
    assert.ok(
      !deploymentPage.includes(removed),
      `deployment page still carries the removed address ${removed}`,
    );
  }
});
