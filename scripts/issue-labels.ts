// Turns the Area and Priority answers of an issue form into labels. GitHub cannot do that itself: a form sets only
// the fixed labels of its template. .github/workflows/issue-labels.yml runs this with Node alone (no install), and
// takes the body through the environment, never through a command line.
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

/** The labels of the options chosen under the two headings; none for a body that no form wrote. */
export function labelsFrom(body: string): string[] {
  const sections = body.replaceAll("\r\n", "\n").split(/^### /m);
  return Object.entries(labelOf).flatMap(([heading, options]) => {
    const answer = sections.find((section) => section.startsWith(`${heading}\n`)) ?? "";
    return Object.entries(options).flatMap(([option, label]) => (answer.slice(heading.length).includes(option) ? [label] : []));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  for (const label of labelsFrom(process.env.ISSUE_BODY ?? "")) console.log(label);
