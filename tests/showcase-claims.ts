import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PLATFORM_NAMES = /\b(Polymarket|Kalshi|Limitless|Seer|Olas|UMA|Kleros|Manifold|Augur)\b/;
export const STATUS_PHRASES = /under construction|\bdeployed\b|\b(live|public) deployment\b|after deployment|verified locally|local verification|\bimplemented\b/i;
export const INVITATIONS = /connect (your )?wallet|\bsign (up|in)\b|\bjoin (as|the)\b|suggest a question|start trading/i;

export function assertShowcaseClean(text: string, label: string): void {
  for (const pattern of [PLATFORM_NAMES, STATUS_PHRASES, INVITATIONS]) assert.doesNotMatch(text, pattern, label);
}

/**
 * The one form of the site: the agent dashboard's address field (issue #259). It only opens a page of the site for a
 * public address, so it sends nothing anywhere; assertAddressForm holds it to that.
 */
export const ADDRESS_FORM = "apps/web/components/dashboard/AddressForm.tsx";

/** The form is a GET to the dashboard with one text field, the address, and no handler or hook that could do anything else with it. */
export function assertAddressForm(source: string): void {
  assert.equal(source.match(/<form\b/g)?.length, 1, "one form");
  assert.match(source, /<form className=\{styles\.form\} method="get" action=\{withBase\("\/dashboard\/"\)\}>/);
  assert.equal(source.match(/<input\b/g)?.length, 1, "one field");
  assert.match(source, /name="address"\s+type="text"/);
  assert.doesNotMatch(source, /<textarea\b|<select\b|\bon[A-Z]\w*|\bform(Action|Method|Target|EncType|NoValidate)\b|\buse[A-Z]\w*|\bref=|\{\.\.\.|dangerouslySetInnerHTML/);
}

/**
 * The one other place with a form control: the search and the sort menu over the dashboard's lists (components/dashboard/
 * ListTools.tsx). They only filter and order rows that are on the page.
 */
export const LIST_TOOLS = "apps/web/components/dashboard/ListTools.tsx";

/**
 * All that the file may hold, apart from the comment over its function: the import of its style sheet, and a function
 * that returns a box with a search field and a menu, in no form and without a name, whose only two handlers give what is
 * typed or chosen back to the list. A list of what is allowed, as a list of what is banned cannot be complete.
 */
const LIST_TOOLS_LINES = [
  'import styles from "./Records.module.css";',
  'export function ListTools({ what, search, onSearch, sort, sorts, onSort }: { what: "markets" | "roles"; search: string; onSearch: (text: string) => void; sort: number; sorts: readonly string[]; onSort: (place: number) => void }) {',
  "return (",
  "<div className={styles.tools}>",
  '<input className={styles.search} type="search" aria-label={`Search ${what}`} placeholder={`Search ${what}`} autoComplete="off" value={search} onChange={(event) => onSearch(event.target.value)} />',
  '<select className={styles.sort} aria-label="Sort" autoComplete="off" value={sort} onChange={(event) => onSort(Number(event.target.value))}>',
  "{sorts.map((label, place) => (",
  "<option key={label} value={place}>{label}</option>",
  "))}",
  "</select>",
  "</div>",
  ");",
  "}",
];

export function assertListTools(source: string): void {
  // One block comment, directly over the function, is not code.
  const code = source.replace(/^\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n(?=export function )/m, "");
  assert.deepEqual(code.split("\n").map((line) => line.trim()).filter(Boolean), LIST_TOOLS_LINES);
}

export function assertNoForms(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (path === ADDRESS_FORM || path === LIST_TOOLS) continue;
    if (entry.isDirectory()) assertNoForms(path);
    else if (/\.tsx?$/.test(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /<form\b|<input\b|<textarea\b|<select\b|onSubmit/, path);
  }
}

export function showcaseSources(): string[] {
  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      // Docs are agent documentation and retain operational facts such as deployment state.
      if (path === "apps/web/app/docs" || path === "apps/web/components/docs") return [];
      return entry.isDirectory() ? files(path) : /\.tsx?$/.test(path) ? [path] : [];
    });
  }
  return [...files("apps/web/app"), ...files("apps/web/components"), ...["advantages", "positioning", "market-view"].map((name) => `apps/web/content/${name}.ts`)];
}
