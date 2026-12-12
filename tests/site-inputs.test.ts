import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
// @ts-expect-error Plain JS module without a declaration file (the Pages workflow runs it under plain Node).
import { isSiteChange } from "../scripts/site-inputs.mjs";

// The Pages workflow redeploys and tags only when one of these paths changed since the last site
// release. A missed input ships a stale site; a false positive costs one extra deploy and tag.

const script = fileURLToPath(new URL("../scripts/site-inputs.mjs", import.meta.url));

test("web source, content, assets and scripts are site changes", () => {
  for (const path of [
    "apps/web/app/page.tsx",
    "apps/web/components/docs/Toc.tsx",
    "apps/web/content/docs/concepts.md",
    "apps/web/lib/docs/registry.ts",
    "apps/web/public/video/blink-intro.mp4",
    "apps/web/scripts/copy-deployments.ts",
    "apps/web/next.config.ts",
    "apps/web/package.json",
    "apps/web/tsconfig.json",
  ])
    assert.equal(isSiteChange([path]), true, path);
});

test("a published deployment manifest is a site change, the template and other chains are not", () => {
  assert.equal(
    isSiteChange(["deployments/base-sepolia/p2-alpha-1.manifest.json"]),
    true,
  );
  assert.equal(
    isSiteChange(["deployments/base-sepolia/manifest.template.json"]),
    false,
  );
  assert.equal(isSiteChange(["deployments/local/dev.manifest.json"]), false);
});

test("the web-consumed package, the toolchain pins and the export check are site changes", () => {
  for (const path of [
    "packages/schemas/src/index.ts",
    "packages/schemas/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".nvmrc",
    ".npmrc",
    "scripts/check-pages-export.mjs",
    "scripts/site-inputs.mjs",
  ])
    assert.equal(isSiteChange([path]), true, path);
});

test("paths the site build never reads are not site changes", () => {
  for (const path of [
    "docs/ROADMAP.md",
    "docs/DEVELOPMENT.md",
    "README.md",
    ".gitattributes",
    ".github/workflows/ci.yml",
    "contracts/src/Market.sol",
    "apps/api/src/server.ts",
    "packages/domain/src/index.ts",
    "packages/client/src/index.ts",
    "tests/site-inputs.test.ts",
    "video/src/index.ts",
    "examples/agents/src/trader.ts",
  ])
    assert.equal(isSiteChange([path]), false, path);
});

test("one site path among others is enough, and no paths is no change", () => {
  assert.equal(
    isSiteChange(["docs/ROADMAP.md", "apps/web/app/page.tsx", ".gitattributes"]),
    true,
  );
  assert.equal(isSiteChange([]), false);
});

test("a path that only shares a prefix with an input is not an input", () => {
  assert.equal(isSiteChange(["apps/web-other/src/a.ts"]), false);
  assert.equal(isSiteChange(["packages/schemas-extra/a.ts"]), false);
});

test("the command line reads paths from stdin and prints true or false", () => {
  const run = (input: string) =>
    spawnSync(process.execPath, [script], { input, encoding: "utf8" });
  const changed = run("docs/ROADMAP.md\napps/web/app/page.tsx\n");
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(changed.stdout.trim(), "true");
  const unchanged = run(".gitattributes\n");
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(unchanged.stdout.trim(), "false");
  assert.equal(run("").stdout.trim(), "false");
});

type PagesJob = {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps?: { env?: Record<string, string>; run?: string }[];
};
const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8")) as {
  permissions: Record<string, string>;
  jobs: Record<string, PagesJob>;
};

test("the Pages workflow deploys only for a changed site and tags only after a successful deploy", () => {
  assert.equal(pages.jobs.build?.needs, "changes");
  assert.match(String(pages.jobs.build?.if), /outputs\.deploy == 'true'/);
  assert.deepEqual(pages.jobs.tag?.needs, ["changes", "deploy"]);
  assert.match(String(pages.jobs.tag?.if), /outputs\.changed == 'true'/);
  assert.ok(
    !/always\(\)|failure\(\)/.test(String(pages.jobs.tag?.if)),
    "the tag job must keep the implicit success() so a failed deploy never tags",
  );
});

test("the tag job publishes a GitHub Release with the tag message, idempotently", () => {
  const step = pages.jobs.tag?.steps?.find((s) => s.run?.includes("git push origin"));
  assert.ok(step?.run, "expected the tagging step");
  assert.equal(step.env?.GH_TOKEN, "${{ github.token }}");
  assert.ok(!step.run.includes("${{"), "no expression inside run:");
  const create = 'gh release create "$tag" --verify-tag --title "Site release $tag" --notes-file "$RUNNER_TEMP/tag-message.txt"';
  assert.ok(step.run.includes(create), "expected gh release create with --notes-file");
  // One release step runs after the tag push and also when the tag already existed, so a re-run heals.
  assert.ok(step.run.indexOf("git push origin") < step.run.indexOf(create));
  assert.ok(step.run.includes('gh release view "$tag" >/dev/null 2>&1 || ' + create));
  assert.ok(!/exit 0/.test(step.run), "an existing tag must not skip the release");
});

test("only the tag job may write repository contents", () => {
  assert.equal(pages.permissions.contents, "read");
  assert.deepEqual(pages.jobs.tag?.permissions, { contents: "write" });
  for (const [name, job] of Object.entries(pages.jobs))
    if (name !== "tag") assert.equal(job.permissions, undefined, name);
});

test("the workflow's git path listings are unquoted, so a non-ASCII site path is still detected", () => {
  const workflow = readFileSync(".github/workflows/pages.yml", "utf8");
  const listings = workflow.match(/git (?:-c \S+ )*(?:diff|diff-tree) [^|\n]*\| node scripts\/site-inputs\.mjs/g) ?? [];
  assert.equal(listings.length, 2, "expected the two path listings that feed site-inputs.mjs");
  for (const listing of listings)
    assert.match(listing, /^git -c core\.quotepath=off /, listing);

  // Run the same listing against a real repository: by default git prints "apps/web/public/\344..." for this path.
  const repo = mkdtempSync(join(tmpdir(), "site-inputs-"));
  try {
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    mkdirSync(join(repo, "apps/web/public"), { recursive: true });
    writeFileSync(join(repo, "apps/web/public/\u4ecb\u7d39.mp4"), "x");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
    const names = git("-c", "core.quotepath=off", "diff-tree", "--root", "-r", "--no-commit-id", "--name-only", "--no-renames", "HEAD");
    assert.equal(names.status, 0, names.stderr);
    const out = spawnSync(process.execPath, [script], { input: names.stdout, encoding: "utf8" });
    assert.equal(out.stdout.trim(), "true");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
