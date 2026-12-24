import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// "The pinned toolchain" (AGENTS.md). .nvmrc is the pin; package.json's devEngines.runtime makes
// pnpm run every script with that Node, whatever `node` the shell has. These tests fail when the
// pin is bypassed (a bare `node` on another version) and when the places that repeat it drift.

const read = (path: string): string => readFileSync(path, "utf8");
const pinned = read(".nvmrc").trim();

function versionProblem(running: string, wanted: string): string | undefined {
  return running === `v${wanted}`
    ? undefined
    : `tests run on Node ${running}, but .nvmrc pins v${wanted}: run them through pnpm (pnpm test, pnpm check), ` +
        "which downloads and uses the pinned version, or switch Node with your version manager.";
}

interface Manifest {
  engines?: { node?: string };
  devEngines?: { runtime?: { name?: string; version?: string; onFail?: string } };
  devDependencies?: Record<string, string>;
}

// A tag with a variant suffix is an image wherever it stands. Without one, `node:1000` is also a user,
// a group or a port, so it counts only where an image is named: `FROM`, `--from=`, `image:` and the
// start of a line (an argument of `docker run` on a line of its own).
const taggedImage = /\bnode:(\d+(?:\.\d+)*)-/g;
const untaggedImage =
  /(?:^[ \t]*(?:FROM[ \t]+(?:--\S+[ \t]+)*)?|--from=|\bimage:[ \t]*)["']?(?:[\w.-]+(?::\d+)?\/)*node:(\d+(?:\.\d+)*)(?!-|\.?\w)/gm;

// Where the pin is written again, and the ways it can be wrong there.
function pinProblems(manifest: Manifest, lockfile: string, dockerfiles: Map<string, string>, wanted: string): string[] {
  const problems: string[] = [];
  const runtime = manifest.devEngines?.runtime;
  if (runtime?.name !== "node" || runtime.version !== wanted || runtime.onFail !== "download") {
    problems.push(`package.json devEngines.runtime must be node ${wanted} with onFail "download"`);
  }
  if (!lockfile.includes(`node@runtime:${wanted}:`)) {
    problems.push(`pnpm-lock.yaml does not lock node@runtime:${wanted}: run pnpm install`);
  }
  for (const [name, content] of dockerfiles) {
    for (const match of [taggedImage, untaggedImage].flatMap((image) => [...content.matchAll(image)])) {
      if (match[1] !== wanted) problems.push(`${name} uses node:${match[1]}, not ${wanted}`);
    }
  }
  return problems;
}

const imageFiles = (): Map<string, string> =>
  new Map(
    [...readdirSync("infra").filter((name) => name.startsWith("Dockerfile.")).map((name) => `infra/${name}`), "scripts/video-docker.sh"].map(
      (path) => [path, read(path)],
    ),
  );

test("a Node version other than the pinned one is refused with both versions named", () => {
  assert.equal(versionProblem("v22.23.1", "22.23.1"), undefined);
  const message = versionProblem("v22.24.0", "22.23.1");
  assert.match(message ?? "", /v22\.24\.0.*v22\.23\.1/);
  assert.equal(message?.includes("\n"), false);
});

test("a pin that drifts from .nvmrc is reported", () => {
  const manifest = { devEngines: { runtime: { name: "node", version: "1.2.3", onFail: "download" } } };
  const lockfile = "  node@runtime:1.2.3:\n";
  const images = new Map([["infra/Dockerfile.x", "FROM node:1.2.3-slim\n"]]);
  assert.deepEqual(pinProblems(manifest, lockfile, images, "1.2.3"), []);
  assert.equal(pinProblems({}, lockfile, images, "1.2.3").length, 1);
  assert.equal(
    pinProblems({ devEngines: { runtime: { name: "node", version: "1.2.3", onFail: "warn" } } }, lockfile, images, "1.2.3").length,
    1,
  );
  assert.equal(pinProblems(manifest, "", images, "1.2.3").length, 1);
  assert.match(pinProblems(manifest, lockfile, new Map([["d", "FROM node:9-slim"]]), "1.2.3").join(), /node:9/);
  for (const image of ["node:9", "node:9 AS runtime", "node:9.9@sha256:abc", '"node:9"', "node:9."]) {
    assert.match(pinProblems(manifest, lockfile, new Map([["d", `FROM ${image}\n`]]), "1.2.3").join(), /node:9/, image);
  }
  // An image is also named on a line of its own in a script, as a build stage and under `image:`.
  for (const line of ["  node:9 bash -c 'x'", "COPY --from=node:9 /a /b", "FROM --platform=linux/amd64 docker.io/library/node:9", "    image: node:9"]) {
    assert.match(pinProblems(manifest, lockfile, new Map([["d", `${line}\n`]]), "1.2.3").join(), /node:9/, line);
  }
  // A user, a group and a port are not tags.
  const other = "FROM node:1.2.3-slim\nUSER node:1000\nCOPY --chown=node:1000 . .\nRUN chown node:1000 /a\nENV RPC=http://node:8545/\n";
  assert.deepEqual(pinProblems(manifest, lockfile, new Map([["d", other]]), "1.2.3"), []);
  assert.deepEqual(pinProblems(manifest, lockfile, new Map([["d", "FROM node:1.2.3@sha256:abc AS a\nCOPY --chown=node:node . .\n"]]), "1.2.3"), []);
});

test("the tests run on the Node version .nvmrc pins", () => {
  assert.equal(versionProblem(process.version, pinned), undefined);
});

test("package.json, the lockfile and the images pin the Node version .nvmrc does", () => {
  const manifest = JSON.parse(read("package.json")) as Manifest;
  assert.deepEqual(pinProblems(manifest, read("pnpm-lock.yaml"), imageFiles(), pinned), []);
});

// With devEngines.runtime, any pnpm command that reinstalls writes package.json back with these
// sorted: any other order shows up as an unrelated change in the next contributor's tree.
test("devDependencies stay in the order pnpm writes them", () => {
  const names = Object.keys((JSON.parse(read("package.json")) as Manifest).devDependencies ?? {});
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "en")));
});
