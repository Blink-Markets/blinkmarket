import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { labelsFrom, labelOf } from "../scripts/issue-labels.ts";

// Every issue template asks for a priority and an area, and scripts/issue-labels.ts turns the answers into labels.

type Field = { type: string; id?: string; attributes: { label?: string; multiple?: boolean; options?: string[] }; validations?: { required?: boolean } };
const folder = ".github/ISSUE_TEMPLATE/";
const templates = readdirSync(folder)
  .filter((name) => name !== "config.yml")
  .map((name) => ({ name, form: parse(readFileSync(folder + name, "utf8")) as { labels: string[]; body: Field[] } }));

/** The body GitHub writes for a form: a heading for each field, then the answer. */
const answered = (area: string, priority: string) =>
  `### Summary\n\nThe API and the Docs disagree. Priority: High\n\n### Area\n\n${area}\n\n### Priority\n\n${priority}\n\n### Details\n\nDeployment\n`;

test("every template requires a priority and an area, and each option has a label", () => {
  assert.ok(templates.length >= 3, "the templates were not found");
  for (const { name, form } of templates) {
    assert.equal(form.labels.length, 1, `${name}: one label for the kind of issue`);
    for (const label of ["Area", "Priority"] as const) {
      const field = form.body.find((f) => f.attributes.label === label);
      assert.equal(field?.type, "dropdown", `${name}: ${label}`);
      assert.equal(field.validations?.required, true, `${name}: ${label} is required`);
      assert.equal(field.attributes.multiple ?? false, label === "Area", `${name}: ${label}`);
      assert.deepEqual(field.attributes.options, Object.keys(labelOf[label]), `${name}: ${label}`);
    }
  }
});

test("the chosen options become labels, and the rest of the text does not", () => {
  assert.deepEqual(labelsFrom(answered("Contracts", "High: blocks a launch or other work, or puts funds or a live service at risk")), [
    "area: contracts",
    "priority: high",
  ]);
  // GitHub joins several options with a comma, and one option holds commas of its own.
  const areas = Object.keys(labelOf.Area);
  assert.deepEqual(labelsFrom(answered(areas.join(", "), "Low: not urgent, or deferred on purpose")), [
    ...Object.values(labelOf.Area),
    "priority: low",
  ]);
  assert.deepEqual(labelsFrom(answered("Docs", "Medium: planned, and nothing waits on it yet").replaceAll("\n", "\r\n")), [
    "area: docs",
    "priority: medium",
  ]);
});

test("a body without the two answers gives no label", () => {
  for (const body of ["", "A plain text about Contracts.", answered("_No response_", "_No response_"), "### Area\n\n### Priority\n"])
    assert.deepEqual(labelsFrom(body), [], body);
});

test("the script prints one label a line, and shell text in a body stays text", () => {
  const run = (ISSUE_BODY: string) => execFileSync(process.execPath, ["scripts/issue-labels.ts"], { env: { ...process.env, ISSUE_BODY }, encoding: "utf8" });
  assert.equal(run(answered("Web or video, $(touch x)", "`id`")), "area: web\n");
  assert.equal(run(""), "");
});

test("the workflow labels an issue only when it is opened, and gives its text to no shell", () => {
  const source = readFileSync(".github/workflows/issue-labels.yml", "utf8");
  const workflow = parse(source) as { on: unknown; permissions: unknown; jobs: Record<string, { steps: { run?: string }[] }> };
  // Not on an edit: bodies are kept current, and an edit must not undo a priority a maintainer changed.
  assert.deepEqual(workflow.on, { issues: { types: ["opened"] } });
  assert.deepEqual(workflow.permissions, { contents: "read", issues: "write" });
  for (const step of Object.values(workflow.jobs).flatMap((job) => job.steps)) assert.doesNotMatch(step.run ?? "", /\$\{\{/);
});
