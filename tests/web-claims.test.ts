import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ADDRESS_FORM, assertAddressForm, assertListTools, assertNoForms, assertShowcaseClean, LIST_TOOLS, showcaseSources } from "./showcase-claims.ts";

const root = "apps/web";
const banned = [
  "platform forecaster", "two platform forecasters", "A human approves", "administrator creates",
  "allowlisted proposer", "designated arbiter", "private signer", "internal trader", "operator mandate",
  "reserved for the Blink team", "P3 and P4 rewrite", "describes the v0.1 design", "Permissionless market creation",
  "Operator working notes", "Research cost", "suggest a question", "start trading",
];

function siteFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (path === "content/docs") return [];
    return entry.isDirectory() ? siteFiles(path) : /\.tsx?$/.test(path) ? [path] : [];
  });
}
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("no site page describes a removed v0.1 role as current", () => {
  const files = ["app", "components", "content"].map((dir) => {
    const found = siteFiles(dir);
    assert.ok(found.length > 0, `the scan must see files under ${dir}`);
    return found;
  }).flat();
  for (const file of files) {
    for (const phrase of banned) assert.ok(!read(file).toLowerCase().includes(phrase.toLowerCase()), `${file}: "${phrase}"`);
  }
});

test("the home page states both positioning lines", () => {
  for (const file of ["app/page.tsx"]) {
    const source = read(file);
    for (const name of ["FOR_AGENTS", "FOR_PEOPLE"]) {
      assert.match(source, new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'][^"']*content/positioning["']`));
      assert.match(source, new RegExp(`\\{${name}\\}`));
    }
  }
  // The home page passes the lines to Hero, which must render both.
  assert.match(read("app/page.tsx"), /<Hero\s+people=\{FOR_PEOPLE\}\s+agents=\{FOR_AGENTS\}\s*\/>/);
  const hero = read("components/home/Hero.tsx");
  for (const prop of ["people", "agents"]) assert.match(hero, new RegExp(`<p[^>]*>\\{${prop}\\}</p>`), `Hero renders {${prop}}`);
});

test("how it works states the trust claim with its condition", () => {
  const source = read("app/how-it-works/page.tsx");
  assert.ok(source.includes("Under the publicly listed assumptions"));
  assert.ok(source.includes("/docs/trust"));
});

test("no showcase page names another platform, shows a status or invites people in", () => {
  const files = showcaseSources();
  assert.ok(files.length > 30, "the scan must see the showcase sources");
  for (const file of files) assertShowcaseClean(readFileSync(file, "utf8"), file);
});
test("the website has no form controls but the dashboard's address field and the search and sort of its lists", () => {
  for (const dir of ["apps/web/app", "apps/web/components"]) assertNoForms(dir);
  const source = readFileSync(ADDRESS_FORM, "utf8");
  assertAddressForm(source);
  for (const [found, planted] of [
    ['method="get"', 'method="post"'],
    ['withBase("/dashboard/")', '"https://example.com/"'],
    ["<input", '<input type="password" /><input'],
    ['name="address"', 'name="key"'],
    ["<form ", "<form onSubmit={send} "],
    ["<input", "<input onKeyDown={send}"],
    ["<input", "<input onBlur={keep}"],
    ["<input", "<input {...more}"],
    ["<button", '<button formMethod="post"'],
    ["<button", "<button onClick={send}"],
  ] as const) {
    assert.ok(source.includes(found));
    assert.throws(() => assertAddressForm(source.replace(found, planted)), planted);
  }
});

test("the search and sort of the dashboard's lists hold their two controls and their handlers, and nothing else", () => {
  const source = readFileSync(LIST_TOOLS, "utf8");
  assertListTools(source);
  for (const [found, planted] of [
    ['type="search"', 'type="password"'],
    ["<input", '<input type="text" /><input'],
    ["<select", "<textarea /><select"],
    ["<div ", "<form "],
    ["<div ", '<button type="submit">Go</button><div '],
    ["<input", '<input name="q"'],
    ["<select", '<select name="sort"'],
    ["<input", '<input form="send"'],
    ["<input", "<input ref={keep}"],
    ["<input", "<input {...more}"],
    ["<input", "<input onKeyDown={send}"],
    ["onSearch(event.target.value)", "fetch(`/find?q=${event.target.value}`)"],
    ["onSearch(event.target.value)", "onSearch(keep(event.target.value))"],
    ["onSort(Number(event.target.value))", 'localStorage.setItem("sort", event.target.value)'],
    ["return (", "window.name = search;\n  return ("],
    ["import styles", 'import { keep } from "./keep.ts";\nimport styles'],
    ["return (", "useEffect(() => {}, [search]);\n  return ("],
    // Each of these passed while the guard listed what was banned.
    ["return (", "new Image ().src = search;\n  return ("],
    ["<div ", "<object data={search} /><div "],
    ["className={styles.tools}", "className={styles.tools} style={{ backgroundImage: `url(/find?q=${search})` }}"],
    ["return (", "caches.open(search);\n  return ("],
    ["return (", "self.name = search;\n  return ("],
    ["return (", 'self["fet" + "ch"](search);\n  return ('],
    ["return (", "new Worker(search);\n  return ("],
    [`<div className={styles.tools}>`, `<Wrap method="get">`],
    // Nor can anything be tucked into the one comment.
    ["export function", "caches.open(\"all\");\nexport function"],
  ] as const) {
    // Through replaceAll's function, so that a "$" in what is planted stays one.
    const changed = source.replace(found, () => planted);
    // A plant that found nothing would prove nothing.
    assert.notEqual(changed, source, planted);
    assert.throws(() => assertListTools(changed), planted);
  }
});

test("the form guard rejects a docs form", () => {
  mkdirSync("tmp", { recursive: true });
  const dir = mkdtempSync("tmp/form-guard-");
  try {
    mkdirSync(join(dir, "components/docs"), { recursive: true });
    writeFileSync(join(dir, "components/docs/Fixture.tsx"), "<form />");
    assert.throws(() => assertNoForms(dir), /components\/docs\/Fixture\.tsx/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the freshness and what-changed copy has no status words, platform names, invitations or payment wording", () => {
  const files = [
    "components/markets/FreshnessLine.tsx",
    "components/markets/EvidenceChanges.tsx",
    "components/markets/ForecastChart.tsx",
    "app/markets/live/page.tsx",
    "components/markets/LiveMarket.tsx",
    "components/markets/ForecastReasoning.tsx",
    "components/markets/LiveMarkets.tsx",
    "components/markets/read-failure.ts",
    "app/markets/page.tsx",
    "content/market-view.ts",
  ];
  for (const file of files) {
    const source = read(file);
    assertShowcaseClean(source, file);
    assert.doesNotMatch(source, /\b(bounty|bounties|sponsor|sponsors|sponsored|paid baseline|payment|reward)\b/i, file);
    for (const phrase of banned) assert.ok(!source.toLowerCase().includes(phrase.toLowerCase()), `${file}: "${phrase}"`);
  }
  const line = read("components/markets/FreshnessLine.tsx");
  assert.ok(line.includes("Forecasting ended at close"));
});
