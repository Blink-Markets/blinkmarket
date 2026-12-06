import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Real-run material under video/public/demo must never be committed, whatever the file is called.
test("everything under video/public/demo is git-ignored except its .gitignore", () => {
  const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", "--no-index", path], { encoding: "utf8" }).status === 0;
  for (const name of ["run.json", "other.json", "terminal.mkv", "explorer.png", "notes.txt"]) assert.ok(ignored(`video/public/demo/${name}`), name);
  assert.equal(ignored("video/public/demo/.gitignore"), false);
});
