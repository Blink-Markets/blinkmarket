import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chineseLines } from "./check-english.ts";
import { judge, type Mode } from "./check-observe.ts";

// What CONTRIBUTING.md asks of a pull request's title and description. It runs from
// .github/workflows/pr-description.yml with Node alone (no install), taking the event through the
// environment. It observes (docs/VERIFICATION.md): it reports and never fails a pull request.

const mode: Mode = "observe";

export interface Description {
  title: string;
  body: string;
  /** The pull request's head commit. */
  headSha: string;
  /** .github/pull_request_template.md, whose headings are the required sections. */
  template: string;
}

const withoutComments = (text: string): string => text.replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, "");

/** Without the text of comments but with their lines, for a report that names a line. */
const blankedComments = (text: string): string =>
  text.replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ""));

/** The `## ` sections of a text, by heading in lower case. Headings inside code fences are text. */
function sectionsOf(text: string): Map<string, { heading: string; content: string }> {
  const found = new Map<string, { heading: string; content: string }>();
  let current: { heading: string; content: string } | undefined;
  let fence: string | undefined;
  for (const line of withoutComments(text).split("\n")) {
    const [, marker, rest] = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(line) ?? [];
    if (marker) {
      if (fence === undefined) fence = marker;
      else if (marker.startsWith(fence) && rest!.trim() === "") fence = undefined;
    }
    const heading = fence !== undefined ? undefined : /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (heading) {
      current = { heading, content: "" };
      found.set(heading.toLowerCase(), current);
    } else if (current) {
      current.content += line + "\n";
    }
  }
  return found;
}

// Words that end like a past tense, a gerund or a third person and are none of them.
const imperatives = new Set(["embed", "shed", "bring", "ping", "ring", "string", "bias", "alias", "canvas"]);

function titleProblem(title: string): string | undefined {
  const parts = /^[a-z]+(?:\([^)]+\))?!?: (\S+)/.exec(title);
  if (!parts) return "title: write `<type>(<scope>): <imperative subject>`, as the merged history does";
  const verb = parts[1]!.toLowerCase();
  const inflected = /[^e]ed$|ing$|[^su]s$/.test(verb) && !imperatives.has(verb);
  return inflected ? `title: start the subject with an imperative verb, not \`${verb.replace(/[^a-z-]/g, "")}\`` : undefined;
}

function hasResult(verification: string): boolean {
  const rows = verification.split("\n").filter((line) => line.trim().startsWith("|"));
  // The first row is the header and the second its separator.
  return rows.slice(2).some((row) => (row.split("|")[2] ?? "").trim() !== "");
}

/** What accompanies `not run` says something: two words beyond where and when. */
const gives = (reason: string): boolean =>
  (reason.replace(/`[^`]*`/g, "").replace(/\bnot[ -]run\b|\b(locally|here|yet)\b/gi, "").match(/[A-Za-z]{2,}/g) ?? []).length >= 2;

function unreasoned(body: string): string[] {
  const lines = blankedComments(body).split("\n");
  const found: string[] = [];
  lines.forEach((line, index) => {
    if (!/\bnot[ -]run\b/i.test(line)) return;
    const label = /^\s*not run, and why:(.*)$/i.exec(line);
    let explained: boolean;
    if (label) {
      const next = lines.slice(index + 1);
      const end = next.findIndex((other) => /^#/.test(other));
      const below = next.slice(0, end < 0 ? undefined : end).join(" ");
      const written = `${label[1]} ${below}`;
      explained = /\bnone\b/i.test(written) || (/[A-Za-z]{2,}\W+[A-Za-z]{2,}/.test(written) && gives(written));
    } else if (line.trim().startsWith("|")) {
      // The first cell names the command; the reason belongs to the cells after it.
      explained = gives(line.split("|").slice(2).join(" "));
    } else {
      explained = gives(line);
    }
    if (!explained) found.push(`\`not run\` without a reason, on line ${index + 1} of the description`);
  });
  return found;
}

function reviewProblem(review: string, headSha: string): string | undefined {
  const head = headSha.toLowerCase();
  const named = (review.toLowerCase().match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter((word) => /\d/.test(word));
  if (named.some((commit) => head.startsWith(commit))) return undefined;
  if (named.length === 0) return "Review: names no reviewed commit";
  return `Review: the reviewed commit ${named.at(-1)!.slice(0, 7)} is not the head ${head.slice(0, 7)}`;
}

/**
 * Every problem is one line, and quotes the pull request's text only inside that line: it never
 * starts a line of the log with `::`, and the Actions runner's older `##[command]`, which it reads
 * anywhere in a line, is broken up.
 */
export function descriptionProblems({ title, body, headSha, template }: Description): string[] {
  const problems: string[] = [];
  const add = (problem: string | undefined) => problem && problems.push(problem);
  add(titleProblem(title));

  const written = sectionsOf(body);
  const filled = new Map<string, string>();
  for (const [key, asked] of sectionsOf(template)) {
    const content = written.get(key)?.content.trim();
    if (content === undefined) add(`section \`${asked.heading}\` is missing`);
    else if (content === "") add(`section \`${asked.heading}\` is empty`);
    else if (content === asked.content.trim()) add(`section \`${asked.heading}\` is not filled in`);
    else filled.set(key, content);
  }
  const verification = filled.get("verification");
  if (verification !== undefined && !hasResult(verification)) add("Verification: no table row has a result");
  // An untouched section is reported above; its empty "Not run" line says nothing more.
  if (verification !== undefined) for (const problem of unreasoned(body)) add(problem);
  const review = filled.get("review");
  if (review !== undefined) add(reviewProblem(review, headSha));

  for (const hit of chineseLines(title)) add(`title: Chinese outside a quote or code span: ${hit.text}`);
  for (const hit of chineseLines(blankedComments(body))) {
    add(`description line ${hit.line}: Chinese outside a quote or code span: ${hit.text}`);
  }
  return problems.map((problem) => problem.replace(/[\r\n]+/g, " ").replace(/##\[/g, "## ["));
}

function main(env: NodeJS.ProcessEnv): void {
  if (env.PR_AUTHOR_TYPE === "Bot") {
    console.log("Pull request description: skipped, a bot writes its own description.");
    return;
  }
  const template = readFileSync(new URL("../.github/pull_request_template.md", import.meta.url), "utf8");
  const problems = descriptionProblems({
    title: env.PR_TITLE ?? "",
    body: env.PR_BODY ?? "",
    headSha: env.PR_HEAD_SHA ?? "",
    template,
  });
  if (problems.length === 0) {
    console.log("Pull request description: nothing to report.");
    return;
  }
  // One annotation on the pull request's checks; the list is in the log and the job summary.
  console.log(`::warning title=Pull request description::${problems.length} item(s) to fix, listed in this job's summary`);
  judge(mode, "pr-description", problems, "see CONTRIBUTING.md and .github/pull_request_template.md");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.env);
