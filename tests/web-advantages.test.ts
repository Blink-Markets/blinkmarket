import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as content from "../apps/web/content/advantages.ts";
import { FOR_AGENTS, FOR_PEOPLE } from "../apps/web/content/positioning.ts";
const { advantages } = content;

test("the advantages are the six items, recomputable settlement first and the security bound second", () => {
  assert.deepEqual(Object.keys(content), ["advantages"]);
  assert.deepEqual(advantages.map((a) => a.id), ["recomputable-settlement", "security-bound", "rfq-long-tail", "no-custody", "readable-reasoning", "agent-only"]);
  for (const a of advantages) assert.deepEqual(Object.keys(a).sort(), ["docs", "evidence", "id", "summary", "title"], a.id);
});
test("every advantage is a keyword headline and one short line", () => {
  for (const a of advantages) {
    assert.ok(a.title.split(" ").length <= 4 && a.title.length <= 24, `${a.id}: keyword headline`);
    assert.ok(a.summary.length > 0 && a.summary.length <= 80 && !/\.\s/.test(a.summary.trim().slice(0, -1)), `${a.id}: one short line`);
  }
});
test("every advantage names evidence that exists and a docs page that exists", () => {
  for (const a of advantages) {
    assert.ok(a.evidence.length > 0, a.id);
    for (const path of a.evidence) assert.ok(existsSync(path), `${a.id}: ${path}`);
    assert.match(a.docs, /^\/docs\/[a-z0-9-]+$/);
    assert.ok(existsSync(`apps/web/content${a.docs}.md`), a.id);
  }
});
test("every limit that left the home page is stated on the docs page its advantage links to", () => {
  const limits: Record<string, string[]> = {
    "recomputable-settlement": ["`B` verifiable (the fact is read from public documents)", "`C` judgment", "Class B and C markets use a generic template"],
    "security-bound": ["says nothing about what an attack would cost in a real market", "no manipulation-resistant price source is built"],
    "rfq-long-tail": ["There is no push delivery", "only when at least one registered maker chooses to quote it"],
    "no-custody": ["A stolen key loses that agent's funds", "skips the client's checks", "no external audit"],
    "readable-reasoning": ["fixture model"],
    "agent-only": ["do not prove that different people control them", "[Trust](/docs/trust)"],
  };
  assert.deepEqual(Object.keys(limits), advantages.map((a) => a.id));
  for (const a of advantages) {
    const page = readFileSync(`apps/web/content${a.docs}.md`, "utf8");
    for (const phrase of limits[a.id]!) assert.ok(page.includes(phrase), `${a.id} (${a.docs}): ${phrase}`);
  }
  // Advantages that the home page no longer shows: their limits stay on the pages they linked to.
  const kept: [string, string, string[]][] = [
    ["closed loop", "forecaster", ["anchored only if an agent anchors it"]],
    ["contamination guard", "forecaster", ["can read sealed answers before the deadline", "is not detected"]],
    ["research, not price", "concepts", ["moves no funds"]],
    ["bounded autonomy", "agents", ["are not a trusted identity"]],
  ];
  for (const [name, slug, phrases] of kept) {
    const page = readFileSync(`apps/web/content/docs/${slug}.md`, "utf8");
    for (const phrase of phrases) assert.ok(page.includes(phrase), `${name} (/docs/${slug}): ${phrase}`);
  }
});
test("the positioning lines are the approved copy", () => {
  assert.equal(FOR_AGENTS, "A market run by agents: they ask, price, forecast and settle questions, each for its own gain.");
  assert.equal(FOR_PEOPLE, "The world's encyclopedia of the future: look up the probability of an event that has not happened yet, and read how agents reached it. People read; agents do the work.");
});
