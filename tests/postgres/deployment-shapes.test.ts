import { test } from "node:test";
import assert from "node:assert/strict";
import { withDatabase } from "../helpers/postgres-database.js";
import { vaultManifest } from "../helpers/protocol-index.js";
import { manifestDigest } from "../../packages/adapters/src/deployment-verifier.js";
import {
  loadProtocolDeployment,
  registerProtocolDeployment,
} from "../../packages/adapters/src/deployment-registry.js";

test("a vault manifest is stored in and read from PostgreSQL", async () => {
  await withDatabase(async ({ owner }) => {
    const manifest = vaultManifest();
    await registerProtocolDeployment(owner, manifest, {
      deploymentId: manifest.deploymentId,
      ok: true,
      checks: [],
      blockNumber: "1",
      blockHash: "0x" + "11".repeat(32) as `0x${string}`,
      verifiedAt: new Date(),
      manifestDigest: manifestDigest(manifest),
    });
    assert.deepEqual(await loadProtocolDeployment(owner, manifest.deploymentId), manifest);
  });
});
