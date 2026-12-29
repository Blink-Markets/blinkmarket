// Gives a new issue the labels of the Area and Priority chosen in its form. GitHub cannot do that itself: a form sets
// only the fixed labels of its template. .github/workflows/issue-labels.yml runs this with Node alone (no install).
// Anyone can open an issue, so its text is read from the event file and only labels of the list below are sent.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The options of the two dropdowns, as every file of .github/ISSUE_TEMPLATE lists them, and the label of each. */
export const labelOf = {
  Area: {
    Contracts: "area: contracts",
    "Backend (API, worker, indexer, adapters)": "area: backend",
    "Web or video": "area: web",
    "Reference agents": "area: agents",
    Deployment: "area: deployment",
    Docs: "area: docs",
    "Checks (CI, tests, process)": "area: checks",
  },
  Priority: {
    "High: blocks a launch or other work, or puts funds or a live service at risk": "priority: high",
    "Medium: planned, and nothing waits on it yet": "priority: medium",
    "Low: not urgent, or deferred on purpose": "priority: low",
  },
} as const;

/**
 * The labels of the chosen options; none for a body that no form wrote. Every form asks for the priority right after
 * the area, so the last such pair is the answer, whatever headings the text before it holds.
 */
export function labelsFrom(body: string): string[] {
  const pairs = [...body.replaceAll("\r\n", "\n").matchAll(/^### Area\n\n(.*)\n\n### Priority\n\n(.*)$/gm)];
  const [, area = "", priority = ""] = pairs.at(-1) ?? [];
  const chosen = (options: Record<string, string>, answer: string) =>
    Object.entries(options).flatMap(([option, label]) => (answer.includes(option) ? [label] : []));
  return [...chosen(labelOf.Area, area), ...chosen(labelOf.Priority, priority)];
}

async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const { issue } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")) as {
    issue: { number: number; body: string | null; labels: { name: string }[] };
  };
  const labels = labelsFrom(issue.body ?? "");
  const all = [...labels, ...issue.labels.map((label) => label.name)];
  for (const kind of ["area", "priority"])
    if (!all.some((label) => label.startsWith(`${kind}: `)))
      console.log(`::warning::The issue has no "${kind}:" label: add one (CONTRIBUTING.md, Issues).`);
  if (labels.length === 0) return;
  const answer = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${issue.number}/labels`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    body: JSON.stringify({ labels }),
  });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status}: ${await answer.text()}`);
  console.log(`Added: ${labels.join(", ")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.env);
