import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (path: string) => readFileSync(path, "utf8");

test("README records the Base Sepolia generation and the deferred token", () => {
  const readme = read("README.md");
  assert.doesNotMatch(readme, /Nothing is deployed/);
  assert.match(readme, /p2-alpha-1/);
  assert.match(readme, /in testnet testing/);
  assert.match(readme, /2026-12-05/);
  assert.match(readme, /deferred/);
  assert.doesNotMatch(readme, /real issuance of the platform token/);
  const zh = read("README.zh-TW.md");
  assert.doesNotMatch(zh, /目前沒有任何部署/);
  assert.match(zh, /p2-alpha-1/);
  assert.match(zh, /2026-12-05/);
  assert.match(zh, /暫緩/);
});

test("roadmap records the token decision as the later plan", () => {
  const roadmap = read("docs/ROADMAP.md");
  assert.match(roadmap, /2026-12-05/);
  assert.match(roadmap, /deferred/);
  assert.match(roadmap, /stablecoin/);
  assert.match(roadmap, /p2-alpha-1/);
  assert.match(roadmap, /in testnet testing/);
  assert.doesNotMatch(roadmap, /\*\*Real issuance of the platform token\.\*\*/);
});

test("website status copy follows the deployment page and does not claim a public API host", () => {
  const docsDir = "apps/web/content/docs";
  for (const file of readdirSync(docsDir).filter((name) => name.endsWith(".md"))) {
    const text = read(join(docsDir, file));
    assert.doesNotMatch(text, /a public API is running/i, file);
    assert.doesNotMatch(text, /A public API host is running/, file);
    assert.doesNotMatch(text, /Nothing is deployed/, file);
    assert.doesNotMatch(text, /no API host is running/i, file);
  }
  const faq = read("apps/web/content/docs/faq.md");
  assert.match(faq, /p2-alpha-1/);
  assert.match(faq, /in testnet testing/);
  assert.match(faq, /not recorded in this repository/);
  const how = read("apps/web/app/how-it-works/page.tsx");
  assert.doesNotMatch(how, /real issuance of the platform token/);
  assert.match(how, /deferred/);
  assert.match(how, /stablecoin/);
  const llms = read("apps/web/lib/docs/llms.ts");
  assert.doesNotMatch(llms, /a public API is running/);
  assert.match(llms, /p2-alpha-1/);
  assert.match(llms, /in testnet testing/);
  const trust = read("apps/web/content/docs/trust.md");
  assert.match(trust, /2026-12-05/);
  assert.match(trust, /platform token/);
  assert.match(trust, /stablecoin/);
  assert.match(trust, /fixed test price/i);
});

test("living status docs name the deployed generation", () => {
  for (const path of [
    "docs/ARCHITECTURE.md",
    "docs/DEVELOPMENT.md",
    "docs/OPERATIONS.md",
    "docs/P3_REFERENCE_AGENTS.md",
    "docs/D1_EVENT_DRIVEN_FORECASTING.md",
    "contracts/README.md",
  ]) {
    const text = read(path);
    assert.doesNotMatch(text, /Nothing is deployed/, path);
    assert.match(text, /p2-alpha-1/, path);
  }
});
