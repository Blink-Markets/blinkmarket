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

test("OPERATIONS.md names API_CORS_ORIGINS and the freshness routes", () => {
  const text = read("docs/OPERATIONS.md");
  assert.match(text, /API_CORS_ORIGINS/);
  assert.match(text, /API_PUBLIC_READ_LIMIT/);
  assert.ok(text.includes("/v1/markets/<market id>/freshness"), "OPERATIONS.md: no single freshness route");
  assert.ok(text.includes("/v1/markets/freshness"), "OPERATIONS.md: no batch freshness route");
  // The web row no longer says the site is cut off from the backend.
  assert.doesNotMatch(text, /does not connect to the backend/);
  assert.match(text, /^\| Web \| .*public API.*\| None \|$/m);
  // The checklist and its three parts.
  assert.match(text, /^## CORS, caching and the freshness routes$/m);
  assert.match(text, /^### A\. Configuration/m);
  assert.match(text, /^### B\. Checks from outside the host/m);
  assert.match(text, /^### C\. Report/m);
  // The expected headers are named, and no edge cache rule is added for the API routes.
  for (const header of [
    "access-control-allow-origin",
    "access-control-expose-headers",
    "access-control-max-age",
    "vary: Origin",
    "cache-control: public, max-age=60",
    "cf-cache-status: DYNAMIC",
  ])
    assert.ok(text.includes(header), `OPERATIONS.md: the checklist does not name ${header}`);
  assert.match(text, /no cache rule/i);
  // Nothing in it is a secret, a host path or a machine detail.
  assert.doesNotMatch(text, /(^|[\s`(="'])\/(home|data|root|tmp|Users|var|opt|etc)\//m);
  assert.doesNotMatch(text, /0x[0-9a-fA-F]{64}/);
  assert.doesNotMatch(text, /\b(?:\d{1,3}\.){3}\d{1,3}\b/);
});

test("the docs no longer say the site makes no API calls or that the API is not deployed", () => {
  assert.doesNotMatch(read("docs/ARCHITECTURE_GUIDE.md"), /does not show live API market data/);
  const domain = read("docs/DOMAIN.md");
  assert.doesNotMatch(domain, /\| Not deployed\./);
  assert.match(domain, /\| API \| `https:\/\/api\.blinkmarket\.xyz\/`/);
  assert.match(domain, /API_CORS_ORIGINS/);
  const d1 = read("docs/D1_EVENT_DRIVEN_FORECASTING.md");
  assert.doesNotMatch(d1, /makes no API calls/);
  assert.doesNotMatch(d1, /the website shows freshness for labelled sample markets only/);
  assert.match(d1, /^## Live data$/m);
  assert.match(d1, /OQ9 and OQ10 were revised on 2026-12-08/);
  assert.doesNotMatch(d1, /delivered by the live-freshness stage/);
  assert.doesNotMatch(d1, /Real markets were added/);
  const m4 = read("docs/M4_WEB_SHOWCASE_DELIVERY.md");
  assert.match(m4, /Updated 2026-12-12/);
  assert.match(m4, /DOMAIN\.md/);
  const earlier = read("docs/superpowers/plans/2026-11-23-direction-1-event-driven-forecasting.md");
  assert.equal(
    earlier.match(/Revised 2026-12-08: see the \[live-freshness plan\]/g)?.length,
    3,
    "OQ9, OQ10 and Out of scope each carry the revision line",
  );
  assert.match(read("docs/AWS_DEPLOYMENT_PLAN.md"), /freshness routes[^.]*no cache rule/i);
});
