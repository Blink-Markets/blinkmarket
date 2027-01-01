import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
// @ts-expect-error Plain JS module without a declaration file (the Pages workflow runs it under plain Node).
import { isSiteChange } from "../scripts/site-inputs.mjs";

// The Pages workflow redeploys and tags only when one of these paths changed since the last site
// tag. A missed input ships a stale site; a false positive costs one extra deploy and tag.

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

// The tag step, run as written against a scratch repository with a bare origin. `gh` is a stand-in that records its
// calls, so a release the step tried to make shows, and nothing reaches GitHub.
test("the tag job pushes the annotated site tag with its notes, makes no GitHub Release and leaves a tag that exists", () => {
  const step = pages.jobs.tag?.steps?.find((s) => s.run?.includes("git push origin"));
  assert.ok(step?.run, "expected the tagging step");
  assert.deepEqual(Object.keys(step.env ?? {}).sort(), ["BASELINE", "SHA"], "the step needs no token of its own");
  assert.ok(!step.run.includes("${{"), "no expression inside run:");

  const root = mkdtempSync(join(tmpdir(), "site-tag-"));
  try {
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const bin = join(root, "bin");
    const calls = join(root, "gh-calls");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
    // Committed early on a UTC day, and run in a zone 12 hours behind, where it is still the day before: a tag dated in
    // the local zone instead of UTC differs.
    const committed = "2026-03-01T05:00:00Z";
    const env = {
      ...process.env,
      TZ: "Etc/GMT+12",
      GIT_AUTHOR_DATE: committed,
      GIT_COMMITTER_DATE: committed,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      RUNNER_TEMP: root,
    };
    const git = (cwd: string, ...args: string[]) => {
      const out = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env, encoding: "utf8" });
      assert.equal(out.status, 0, `git ${args.join(" ")}: ${out.stderr}`);
      return out.stdout.trim();
    };
    const commit = (subject: string, path: string) => {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), subject);
      git(work, "add", path);
      git(work, "commit", "-q", "-m", subject);
      return git(work, "rev-parse", "HEAD");
    };
    const tagStep = (sha: string, baseline: string) =>
      spawnSync("bash", ["-c", step.run!], { cwd: work, env: { ...env, SHA: sha, BASELINE: baseline }, encoding: "utf8" });
    const tagOf = (sha: string) => `site-${new Date(committed).toISOString().slice(0, 10)}-${sha.slice(0, 7)}`;
    const annotation = (tag: string) => git(origin, "tag", "-l", "--format=%(objecttype)%0a%(contents)", tag);

    git(root, "init", "-q", "--bare", origin);
    git(root, "init", "-q", work);
    git(work, "remote", "add", "origin", origin);
    mkdirSync(join(work, "scripts"));
    copyFileSync(script, join(work, "scripts/site-inputs.mjs"));
    git(work, "add", "scripts");

    const first = commit("Add the site", "apps/web/page.tsx");
    const firstRun = tagStep(first, "");
    assert.equal(firstRun.status, 0, firstRun.stderr);
    assert.equal(annotation(tagOf(first)), `tag\nSite deploy ${tagOf(first)}\n\nFirst site deploy.`);

    commit("Change the header", "apps/web/header.tsx");
    commit("Change the API", "apps/api/server.ts");
    const third = commit("Change the footer", "apps/web/footer.tsx");
    const next = tagStep(third, tagOf(first));
    assert.equal(next.status, 0, next.stderr);
    assert.equal(annotation(tagOf(third)), `tag\nSite deploy ${tagOf(third)}\n\n- Change the header\n- Change the footer`);

    const before = git(origin, "for-each-ref");
    const again = tagStep(third, tagOf(first));
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already exists/);
    assert.equal(git(origin, "for-each-ref"), before, "an existing tag is left as it is");

    assert.ok(!existsSync(calls), "the step called gh");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the tag job may write repository contents", () => {
  assert.equal(pages.permissions.contents, "read");
  assert.deepEqual(pages.jobs.tag?.permissions, { contents: "write" });
  // The walk needs none of what the deploy may do, so it states less than it would inherit.
  assert.deepEqual(pages.jobs.walk?.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(pages.jobs))
    if (!["tag", "walk"].includes(name)) assert.equal(job.permissions, undefined, name);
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
