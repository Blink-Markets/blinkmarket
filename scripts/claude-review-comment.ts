// Posts Claude's review of a pull request as one comment. .github/workflows/claude-review.yml runs this with Node
// alone (no install), in a job that has no API key. One comment and no line threads: the branch rules hold a merge
// until every thread is resolved, and this review is advice.
import { fileURLToPath } from "node:url";

export type Review = {
  summary: string;
  findings: { severity: "Important" | "Nit" | "Pre-existing"; file: string; line: number; title: string; failure: string }[];
};

/** GitHub refuses a comment longer than this. */
const longest = 65_536;

/** The comment for a review of `sha`; `repository` is its address on GitHub. */
export function commentFor(review: Review, repository: string, sha: string): string {
  const findings = review.findings.map(({ severity, file, line, title, failure }) => {
    const link = `${repository}/blob/${sha}/${file.split("/").map(encodeURIComponent).join("/")}#L${line}`;
    return `**${severity}: ${title}** ([${file}:${line}](${link}))\n\n${failure}`;
  });
  const end =
    "\n\n---\n_Advice, not an approval. Claude read the code against REVIEW.md and ran nothing. " +
    "To review a later commit, remove the `claude-review` label and add it again._";
  const text = [`### Claude review of ${sha.slice(0, 7)}`, review.summary, ...(findings.length ? findings : ["No findings."])]
    .join("\n\n")
    // Solidity's @dev or a package's @scope would notify the account of that name.
    .replace(/@(?=[\w-])/g, "@\u200b");
  // Not the first half of a character that the cut would split.
  return text.slice(0, longest - end.length).replace(/[\uD800-\uDBFF]$/, "") + end;
}

async function main(env: NodeJS.ProcessEnv): Promise<void> {
  if (!env.REVIEW) throw new Error("The review job gave no review: see its log.");
  const answer = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${env.PR_NUMBER}/comments`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    body: JSON.stringify({
      body: commentFor(JSON.parse(env.REVIEW) as Review, `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`, env.PR_HEAD_SHA!),
    }),
  });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status}: ${await answer.text()}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.env);
