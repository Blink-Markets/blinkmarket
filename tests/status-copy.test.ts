import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (path: string) => readFileSync(path, "utf8");

const PLAN = /does not issue a platform token/;
const REPLACED = /will be replaced by a stablecoin/;
const STATED_AS_FACT = /juror stake (are|is) a stablecoin/i;
const PLANNED = /(Collateral and juror stake|juror stake) will be a stablecoin/;

test("README states the stablecoin plan and the current testnet", () => {
  const readme = read("README.md");
  assert.doesNotMatch(readme, /Nothing is deployed/);
  assert.doesNotMatch(readme, /deferred/);
  assert.doesNotMatch(readme, /tokenless/);
  assert.doesNotMatch(readme, /alpha-2/);
  assert.doesNotMatch(readme, /kept as history/);
  assert.doesNotMatch(readme, /real issuance of the platform token/);
  assert.match(readme, /p2-alpha-1/);
  assert.match(readme, /in testnet testing/);
  assert.match(readme, PLAN);
  assert.match(readme, /stablecoin/);
  assert.match(readme, /BlinkToken/);
  assert.match(readme, REPLACED);
  assert.match(readme, PLANNED);
  assert.doesNotMatch(readme, /no real addresses/);
  assert.match(readme, /deployments\/ +release manifest template and the recorded p2-alpha-1 manifest/);
  assert.doesNotMatch(readme, STATED_AS_FACT);
  assert.match(readme, /https:\/\/api\.blinkmarket\.xyz/);
  assert.doesNotMatch(readme, /does not publish an API host/);
  const zh = read("README.zh-TW.md");
  assert.doesNotMatch(zh, /目前沒有任何部署/);
  assert.doesNotMatch(zh, /暫緩/);
  assert.doesNotMatch(zh, /alpha-2/);
  assert.match(zh, /p2-alpha-1/);
  assert.match(zh, /https:\/\/api\.blinkmarket\.xyz/);
  assert.match(zh, /公開 API/);
  assert.doesNotMatch(zh, /不公布 API 主機/);
  assert.match(zh, /不會發行平台代幣/);
  assert.match(zh, /穩定幣/);
  assert.doesNotMatch(zh, /質押都是穩定幣/);
  assert.match(zh, /質押將是穩定幣/);
  assert.doesNotMatch(zh, /不含真實地址/);
  assert.match(zh, /範本與已記錄的 p2-alpha-1 manifest/);
});

test("roadmap states the current deployment and the stablecoin plan", () => {
  const roadmap = read("docs/ROADMAP.md");
  assert.match(roadmap, PLAN);
  assert.match(roadmap, /stablecoin/);
  assert.match(roadmap, /BlinkToken/);
  assert.match(roadmap, REPLACED);
  assert.match(roadmap, /p2-alpha-1/);
  assert.match(roadmap, /in testnet testing/);
  assert.doesNotMatch(roadmap, /tokenless/);
  assert.doesNotMatch(roadmap, /alpha-2/);
  assert.doesNotMatch(roadmap, /v0\.1 baseline/);
  assert.doesNotMatch(roadmap, /Nothing was deployed/);
  assert.doesNotMatch(roadmap, /kept as history/);
  assert.doesNotMatch(roadmap, /real issuance of the platform token/);
});

test("website status copy names the public API", () => {
  const docsDir = "apps/web/content/docs";
  for (const file of readdirSync(docsDir).filter((name) => name.endsWith(".md"))) {
    const text = read(join(docsDir, file));
    assert.doesNotMatch(text, /a public API is running/i, file);
    assert.doesNotMatch(text, /A public API host is running/, file);
    assert.doesNotMatch(text, /Nothing is deployed/, file);
    assert.doesNotMatch(text, /no API host is running/i, file);
    assert.doesNotMatch(text, /tokenless/, file);
    assert.doesNotMatch(text, /platform token was deferred/, file);
    assert.doesNotMatch(text, /kept as history/, file);
    assert.doesNotMatch(text, /does not publish an API host/, file);
    assert.doesNotMatch(text, /does not publish a host/, file);
    assert.doesNotMatch(text, /not recorded in this repository/, file);
    assert.doesNotMatch(text, STATED_AS_FACT, file);
  }
  const faq = read("apps/web/content/docs/faq.md");
  assert.match(faq, /p2-alpha-1/);
  assert.match(faq, /in testnet testing/);
  assert.match(faq, /https:\/\/api\.blinkmarket\.xyz/);
  assert.match(faq, PLAN);
  const how = read("apps/web/app/how-it-works/page.tsx");
  assert.doesNotMatch(how, /real issuance of the platform token/);
  assert.doesNotMatch(how, /deferred/);
  assert.doesNotMatch(how, /\bdeployed\b/);
  assert.match(how, PLAN);
  assert.match(how, /stablecoin/);
  assert.doesNotMatch(how, STATED_AS_FACT);
  assert.match(how, PLANNED);
  const llms = read("apps/web/lib/docs/llms.ts");
  assert.doesNotMatch(llms, /a public API is running/);
  assert.match(llms, /p2-alpha-1/);
  assert.match(llms, /in testnet testing/);
  assert.match(llms, PLAN);
  assert.match(llms, PLANNED);
  assert.doesNotMatch(llms, STATED_AS_FACT);
  assert.match(llms, /https:\/\/api\.blinkmarket\.xyz/);
  assert.doesNotMatch(llms, /does not publish a host/);
  const trust = read("apps/web/content/docs/trust.md");
  assert.match(trust, PLAN);
  assert.match(trust, /stablecoin/);
  assert.match(trust, /BlinkToken/);
  assert.match(trust, /fixed test price/i);
  assert.doesNotMatch(trust, /That price source is not built/);
  assert.match(trust, /`FixedPriceSource` is the only price source/);
  assert.match(trust, /no manipulation-resistant price source is built/);
  assert.match(trust, /says nothing about what an attack would cost in a real market/);
  const deployment = read("apps/web/content/docs/deployment.md");
  assert.match(deployment, PLAN);
  assert.match(deployment, /BlinkToken/);
  assert.match(deployment, REPLACED);
  for (const path of [
    "apps/web/content/docs/api.md",
    "apps/web/content/docs/deployment.md",
    "apps/web/content/docs/onboarding.md",
    "apps/web/content/docs/agents.md",
  ]) {
    assert.match(read(path), /https:\/\/api\.blinkmarket\.xyz/, path);
  }
});

test("the local harness script does not say the project is undeployed", () => {
  const script = read("docs/M5_DEMO_SCRIPT.md");
  assert.doesNotMatch(script, /Nothing is deployed/i);
  assert.doesNotMatch(script, /nothing is deployed/i);
  assert.doesNotMatch(script, /kept as v0\.1 history/);
  assert.match(script, /p2-alpha-1/);
  assert.match(script, PLAN);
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
    assert.doesNotMatch(text, /kept as history/, path);
    assert.match(text, /p2-alpha-1/, path);
  }
  assert.doesNotMatch(read("contracts/README.md"), /alpha-2/);
  assert.match(read("docs/DEVELOPMENT.md"), /deployments\/ +release manifest template and the recorded p2-alpha-1 manifest/);
});
