import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const WEB = "apps/web";

// next/link and next/form fetch the page of every link on screen; components/Link.tsx fetches one when it is reached.
test("the site's pages link to each other through components/Link.tsx only", () => {
  const files = globSync(`${WEB}/{app,components}/**/*.{ts,tsx}`);
  assert.ok(files.length > 50, `the scan must see the site's sources: ${files.length}`);
  const direct = files.filter((file) => /["']next\/(link|form)["']/.test(readFileSync(file, "utf8")));
  assert.deepEqual(direct, [`${WEB}/components/Link.tsx`]);
});

// A stylesheet that only some pages load is preloaded for each link to them, used or not.
test("app/styles.ts loads every stylesheet of the site", () => {
  const listed = [...readFileSync(`${WEB}/app/styles.ts`, "utf8").matchAll(/^import "([^"]+)";$/gm)].map((match) => relative(".", join(WEB, "app", match[1]!)));
  const present = globSync(`${WEB}/{app,components}/**/*.css`);
  assert.ok(present.length > 10, `the scan must see the site's stylesheets: ${present.length}`);
  assert.deepEqual(listed.sort(), present.sort());
  assert.match(readFileSync(`${WEB}/app/layout.tsx`, "utf8"), /^import "\.\/styles\.ts";$/m);
});
