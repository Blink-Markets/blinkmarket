import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadDocs } from "../apps/web/lib/docs/registry.ts";
import { SKETCHES } from "../apps/web/lib/docs/sketches.ts";
import { DOC_SLUGS } from "../apps/web/lib/docs/ia.ts";
import { CONTENT_MAX_BYTES, CONTENT_MEDIA_TYPES } from "../packages/schemas/src/index.ts";

const dir = join(process.cwd(), "apps/web/content/docs");
const pages = loadDocs(dir);

test("every content file parses and has a canonical slug", () => {
  assert.equal(pages.length, readdirSync(dir).filter((f) => f.endsWith(".md")).length);
  for (const p of pages) assert.ok((DOC_SLUGS as readonly string[]).includes(p.slug), `unknown slug ${p.slug}`);
});

test("every internal /docs link points at a canonical page", () => {
  const known = new Set<string>(DOC_SLUGS.map((s) => (s ? `/docs/${s}` : "/docs")));
  for (const p of pages) {
    for (const m of p.body.matchAll(/(?<!!\[[^\]]*)\]\((\/docs(?!-assets\/)[^)#\s]*)(#[^)\s]*)?\)/g)) {
      const target = (m[1] ?? "").replace(/\.md$/, "").replace(/^\/docs\.?$/, "/docs");
      assert.ok(known.has(target), `${p.file}: broken link ${m[1]}`);
    }
  }
});

test("every /docs-assets reference exists", () => {
  for (const p of pages) {
    for (const m of p.body.matchAll(/\((\/docs-assets\/([^)#\s]+))\)/g)) {
      const file = m[2] ?? "";
      const sketch = (SKETCHES as readonly string[]).includes(file.replace(/\.svg$/, "")) && file.endsWith(".svg");
      assert.ok(sketch || existsSync(join(process.cwd(), "apps/web/public/docs-assets", file)), `${p.file}: missing asset ${m[1]}`);
    }
  }
});

test("no placeholders and no invented hosts", () => {
  for (const p of pages) {
    assert.ok(!/\b(TODO|TBD|lorem)\b/i.test(p.source), `${p.file}: placeholder`);
    for (const m of p.source.matchAll(/https?:\/\/([^/\s)`\]]+)/g)) {
      const host = (m[1] ?? "").replace(/[.,;:]+$/, "");
      assert.ok(["blinkmarket.xyz", "api.blinkmarket.xyz", "github.com", ...(p.slug === "deployment" ? ["sepolia.basescan.org", "repo.sourcify.dev"] : [])].includes(host), `${p.file}: host ${host}`);
    }
  }
});

test("docs never ask the reader to run Blink", () => {
  for (const p of pages) {
    assert.ok(!/\bpnpm\b|\bcurl\b|\bgit clone\b|127\.0\.0\.1:\d|BLINK_API_MODE/.test(p.source), `${p.file}: run-it-yourself instruction`);
  }
});

test("all canonical pages exist", () => {
  const have = new Set(pages.map((p) => p.slug));
  for (const s of DOC_SLUGS) assert.ok(have.has(s), `missing page for slug "${s}"`);
});

test("agent guide has the five briefing sections", () => {
  const agents = pages.find((p) => p.slug === "agents");
  assert.ok(agents, "agents.md is missing");
  for (const h of ["1. Purpose and hard rules", "2. Core model", "3. Roles", "4. Reading these docs", "5. Rules and invariants"])
    assert.ok(agents.body.includes(`## ${h}`), `agents.md missing "## ${h}"`);
});

test("no page keeps a v0.1 history notice", () => {
  // The deployment page now records the current deployment; the v0.1 alpha-2 record was removed entirely, so no page carries the notice any more.
  for (const p of pages) {
    const opening = p.body.split(/\n## /)[0] ?? "";
    const notice = /> \[!NOTE\]\n> [^\n]*v0\.1/.test(opening);
    assert.equal(notice, false, `${p.file}: carries a v0.1 notice`);
  }
});

test("the forecaster page does not say that the reference forecaster publishes no reasoning document", () => {
  // The reference forecaster signs the hash of a forecast note and uploads it, so the old sentence is false.
  const forecaster = pages.find((p) => p.slug === "forecaster");
  assert.ok(forecaster, "forecaster.md is missing");
  assert.doesNotMatch(forecaster.body, /publishes no reasoning document/i);
  const duties = forecaster.body.split(/^## /m).find((s) => s.startsWith("Duties\n")) ?? "";
  assert.match(duties, /\*\*Reasoning is optional\.\*\*/);
  assert.match(duties, /forecast note/i);
});

const forecasterPage = () => {
  const forecaster = pages.find((p) => p.slug === "forecaster");
  assert.ok(forecaster, "forecaster.md is missing");
  return forecaster;
};

test("the forecaster page documents the note schema, the salt, the three triggers and the one-answer-per-window rule", () => {
  const body = forecasterPage().body;
  // The note schema: its name, its kinds, the fields a reader checks and the four item statuses.
  assert.match(body, /blink\.forecast-note\/0\.1/);
  for (const field of ["kind", "salt", "checkedAt", "prior", "evidence", "fingerprint", "snapshot", "summary"])
    assert.match(body, new RegExp(`\`${field}\``), `the note field ${field} is not named`);
  for (const word of ["analysis", "carry_forward", "NEW", "CHANGED", "UNCHANGED", "UNREACHABLE"])
    assert.match(body, new RegExp(`\`${word}\``), `${word} is not named`);
  // The salt keeps a sealed answer from being guessed from the hash of a public note.
  assert.match(body, /salt[^.]*(guess|reveal)|(guess|reveal)[^.]*salt/i);
  // The three triggers, the carry-forward and the heartbeat setting.
  assert.match(body, /no earlier forecast/i);
  assert.match(body, /source (?:has |that )?changed|changed source/i);
  assert.match(body, /heartbeat/i);
  assert.match(body, /BLINK_FORECAST_HEARTBEAT_HOURS/);
  assert.match(body, /carr(?:y|ies) (?:it |the earlier probability )?forward|carry-forward/i);
  // Snapshots wait for the deadline, and a window takes one answer.
  assert.match(body, /after the (?:window's )?deadline[^.]*(?:snapshot|archived)|(?:snapshot|archived)[^.]*after the (?:window's )?deadline/i);
  assert.match(body, /one answer per window/i);
  assert.match(body, /withdraw[^.]*(?:does not|doesn't|cannot)[^.]*(?:free|reopen)/i);
});

test("the forecaster page names getMarketFreshness and client.md has its subsection", () => {
  const forecaster = forecasterPage();
  assert.match(forecaster.body, /`getMarketFreshness\(/);
  assert.match(forecaster.body, /\]\(\/docs\/client\)/);
  const client = pages.find((p) => p.slug === "client");
  assert.ok(client, "client.md is missing");
  assert.match(client.body, /^### Reading how fresh a market is$/m);
  assert.match(client.body, /`getMarketFreshness\(client, marketId/);
});

test("the forecaster page warns that fetched page text is untrusted input", () => {
  const body = forecasterPage().body;
  assert.match(body, /untrusted input/i);
  assert.match(body, /prompt injection/i);
  assert.match(body, /treat[^.]*\bas data\b/i);
  // The warning is part of the role's Risks, where a reader weighs them.
  const risks = body.split(/^## /m).find((s) => s.startsWith("Risks\n")) ?? "";
  assert.match(risks, /untrusted input/i);
});

test("agents.md and the examples README say that the reference agents use the public API and the sources the operator opts into", () => {
  const agents = pages.find((p) => p.slug === "agents");
  assert.ok(agents, "agents.md is missing");
  const readme = readFileSync(join(process.cwd(), "examples/agents/README.md"), "utf8");
  // Line 3 of the README and the agents page state the boundary: the API, and the sources the operator opts into.
  assert.match(readme, /They use the public API, `@blink\/client`, `viem`, the contracts and the sources the operator opts into, and nothing else/);
  assert.match(agents.body, /The reference agents use the public API and the sources the operator opts into/);
  assert.match(agents.body, /use only the public docs, the public API, `@blink\/client` and your own keys/);
  // By default the process reads sources only from its world file; BLINK_SOURCE_FETCHER=https is the opt-in and builds httpsFetcher.
  for (const [name, text] of [["agents.md", agents.body], ["README", readme]] as const) {
    assert.match(text, /`httpsFetcher`/, `${name} does not name httpsFetcher`);
    assert.match(text, /fixture/i, `${name} does not name the fixture world`);
    assert.match(text, /BLINK_SOURCE_FETCHER=https/, `${name} does not name the opt-in`);
    assert.match(text, /opts? in/i, `${name} does not say that the operator opts in`);
  }
  assert.match(readme, /BLINK_FORECAST_HEARTBEAT_HOURS/);
  // The README's variable table lists the switch with its default and its error code, and points at the operator notes.
  const row = readme.split("\n").find((line) => line.startsWith("| `BLINK_SOURCE_FETCHER`"));
  assert.ok(row, "the README env table has no BLINK_SOURCE_FETCHER row");
  assert.match(row, /`fixture`/);
  assert.match(row, /`https`/);
  assert.match(row, /INVALID_ENV:BLINK_SOURCE_FETCHER/);
  assert.match(row, /PROXY_CONFIGURED/);
  assert.match(row, /\(#the-forecaster\)/);
  assert.match(readme, /^\*\*Where the pages come from\.\*\*/m);
});

// --- the body of POST /v1/content is the document itself ---

const UPLOAD_RULE_LINK = /\]\(\/docs\/onboarding#[a-z0-9-]+\)/;

test("every page that tells a reader to POST /v1/content says the body is the document itself or links to the rule", () => {
  const uploaders = pages.filter((p) => p.slug !== "onboarding" && p.body.includes("POST /v1/content"));
  assert.ok(uploaders.length >= 5, "expected the role pages and the client page to be found");
  for (const p of uploaders) {
    const lines = p.body.split("\n").filter((l) => l.includes("POST /v1/content"));
    assert.ok(
      lines.some((l) => /\bitself\b/.test(l) || UPLOAD_RULE_LINK.test(l)),
      `${p.file}: no POST /v1/content line says the body is the document itself or links to the rule`,
    );
  }
});

test("onboarding states the upload rule from the schemas and shows an example that follows it", () => {
  const onboarding = pages.find((p) => p.slug === "onboarding");
  assert.ok(onboarding, "onboarding.md is missing");
  const body = onboarding.body;
  assert.match(body, /document itself/i, "onboarding.md does not say the body is the document itself");
  assert.match(body, /Content-Type/, "onboarding.md does not name the Content-Type header");
  assert.match(body, /keccak256/, "onboarding.md does not say the answer's hash is a keccak256");
  for (const type of CONTENT_MEDIA_TYPES) assert.ok(body.includes(`\`${type}\``), `onboarding.md does not list ${type}`);
  assert.ok(body.includes("1 MiB"), "onboarding.md does not give the 1 MiB limit");
  assert.equal(CONTENT_MAX_BYTES, 1024 * 1024);

  // The example is a fenced http block: request line, headers, a blank line, the body.
  const blocks = [...body.replace(/^ +/gm, "").matchAll(/```http\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const example = blocks.find((b) => b.startsWith("POST /v1/content"));
  assert.ok(example, "onboarding.md has no ```http example of POST /v1/content");
  const [head = "", ...rest] = example.replace(/\n+$/, "").split(/\n\s*\n/);
  const requestBody = rest.join("\n\n");
  const contentType = /^content-type:\s*([^;\s]+)/im.exec(head)?.[1]?.toLowerCase();
  assert.ok(contentType && (CONTENT_MEDIA_TYPES as readonly string[]).includes(contentType), `example Content-Type ${contentType} is not accepted`);
  assert.ok(requestBody.length > 0 && Buffer.byteLength(requestBody) <= CONTENT_MAX_BYTES, "example body is empty or too large");
  assert.ok(/^authorization:\s*Bearer /im.test(head), "example has no Authorization header");
  // The body is the document, not an envelope around it.
  const document: unknown = JSON.parse(requestBody);
  assert.ok(document !== null && typeof document === "object" && !Array.isArray(document), "example body is not a JSON object");
  const keys = Object.keys(document);
  assert.ok(!keys.includes("content") && !keys.includes("mediaType"), `example body is an envelope: ${keys.join(", ")}`);
});
