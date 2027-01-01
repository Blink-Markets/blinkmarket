// The reliability checklist: lessons from past bugs, each with a trigger that is read from a diff,
// a check for the author and the reviewer, and the pull requests or issues behind it.
// `pnpm review:checks` prints the items a change triggers; docs/VERIFICATION.md says how an item is
// added and removed. An item needs a source: the same failure in two pull requests or issues, or one
// serious bug. `lines` is optional: when set, a triggering file must also add or remove a matching
// line (removing a guard matters as much as adding one).

/**
 * @typedef {{ ref: string, note: string }} Source
 * @typedef {{ id: string, title: string, paths: RegExp[], lines?: RegExp, check: string, sources: Source[] }} Check
 */

const protocolContracts = /^contracts\/src\/protocol\/.*\.sol$/;

/** @type {Check[]} */
export const checks = [
  {
    id: "contract-deadline-reachable",
    title: "Every accepted contract action can still finish before its deadline",
    paths: [/^contracts\/src\/protocol\/(BlinkMarkets|BlinkResolution)\.sol$/],
    lines: /block\.timestamp|Deadline|Seconds|Window|openAt|closeAt|appealEnd|Duration/,
    check:
      "After this action, can every remaining step (commit, reveal, appeal, finalize, timeout) still happen before the " +
      "final deadline, and is every duration a caller chooses bounded? Evidence: Foundry tests at the exact boundary " +
      "and one second on either side (pnpm test:contracts).",
    sources: [
      { ref: "#78", note: "an accepted appeal could never finalize, so a decided dispute ended INVALID" },
      { ref: "#85", note: "an unbounded duration locked capacity; a rejected creation challenge killed the market" },
      { ref: "#86", note: "an unchallenged, correct proposal ended INVALID after the hard deadline" },
    ],
  },
  {
    id: "contract-change-mirrored-offchain",
    title: "A contract rule change reaches every off-chain copy of the rule",
    paths: [protocolContracts],
    check:
      "For each changed rule or event, list the mechanism model, the reducer and log reader, the read API, the client " +
      "ABI, the reference agents, the drill's expected payouts and the website docs as changed or not needed. " +
      "Evidence: pnpm test:anvil, and a manual run of the autonomous drill when a payout, timeout or resolution rule changed.",
    sources: [
      { ref: "#138", note: "the drill kept the old INVALID payout, so the nightly run failed after #127" },
      { ref: "#84", note: "the model and the reducer diverged; a fallback round would have stalled the indexer" },
      { ref: "#88", note: "the reducer still folded the old reward rule" },
      { ref: "#79", note: "the attack-cost formula had to change in the contract and the model together" },
    ],
  },
  {
    id: "live-generation-still-served",
    title: "The deployed generation still decodes and behaves as before",
    paths: [
      protocolContracts,
      /^packages\/adapters\/src\/(protocol-|deployment-verifier)[^/]*\.ts$/,
      /^packages\/client\/src\/agent-abi\.ts$/,
      /^packages\/schemas\/src\/(protocol-params|deployment)[^/]*\.ts$/,
    ],
    lines: /\bstruct\b|\bevent\b|Params|abiHash|resolutionRules/,
    check:
      "Can p2-alpha-1 still be read, indexed and verified with its own frozen ABI and manifest, and is new behaviour " +
      "chosen per generation? Evidence: tests/protocol-abi-generations.test.ts and tests/deployment-verifier-generations.test.ts.",
    sources: [
      { ref: "#85", note: "the verifier read an old deployment with the new params tuple; a field order made every market look full" },
      { ref: "#86", note: "the verifier and a field position needed the same per-generation fix" },
      { ref: "#127", note: "payout and fee routing needed a per-generation switch" },
    ],
  },
  {
    id: "agent-loop-cannot-wedge",
    title: "A permanently refused item does not retry forever or hold a slot",
    paths: [/^examples\/agents\/src\/(roles|lib)\/.*\.ts$/, /^apps\/worker\/src\/.*\.ts$/],
    check:
      "Follow one item that always fails through several ticks and a restart: is it marked, dropped or backed off, and " +
      "do the other items still progress? Evidence: a test of several ticks on a fake chain that counts sends and RFQs.",
    sources: [
      { ref: "#82", note: "two traders retried a full market 145 times each" },
      { ref: "#103", note: "listing lag made the trader retry a market whose cap was full on chain" },
      { ref: "#107", note: "a kept forecaster intent held the market's slot and blocked the next window" },
      { ref: "#76", note: "an unsendable creation attempt stalled without a trace" },
    ],
  },
  {
    id: "tx-send-once",
    title: "A crash, timeout or parallel call cannot send twice or lose a send",
    paths: [/^examples\/(agents|llm-agent)\/src\/.*\.ts$/, /^apps\/worker\/src\/.*\.ts$/],
    lines: /writeContract|sendTransaction|sendRawTransaction|nonce|waitForTransactionReceipt/,
    check:
      "For a receipt timeout, a crash between save and send, a replaced transaction and two concurrent writes: what is " +
      "sent again, and with which nonce? Evidence: fake-chain tests (tests/agents-send.test.ts, tests/agents-event-reads.test.ts).",
    sources: [
      { ref: "#76", note: "the creator could create a duplicate market after a timeout or crash" },
      { ref: "#116", note: "parallel writes took one nonce; a failed receipt wait lost the hash of a sent transaction" },
    ],
  },
  {
    id: "stale-index-not-proof",
    title: "A lagging index or node is never taken as the current chain state",
    paths: [
      /^examples\/agents\/src\/.*\.ts$/,
      /^apps\/(api|worker|indexer)\/src\/.*\.ts$/,
      /^packages\/application\/src\/.*\.ts$/,
      /^tests\/(alpha|anvil)\/.*\.ts$/,
    ],
    lines: /getLogs|getContractEvents|listMarkets|cursor|confirmations|startBlock|indexedBlock/,
    check:
      "If this read is 30 seconds or a few blocks behind, or the node limits the log range, what wrong decision or " +
      "permanent skip follows? Evidence: a test with a lagging or range-limited fake node, or a wait for the indexed state.",
    sources: [
      { ref: "#103", note: "the API listing showed room that was already taken on chain" },
      { ref: "#139", note: "a test called a role-gated route before the role was indexed, and main failed" },
      { ref: "#76", note: "a lagging node could make 'no event found' final" },
      { ref: "#73", note: "a full-history getLogs exceeded the public RPC range limit" },
    ],
  },
  {
    id: "economic-input-not-gameable",
    title: "One party with many addresses or tiny calls cannot farm or delay rewards",
    paths: [/^contracts\/src\/protocol\/(BlinkMarkets|BlinkResolution|BlinkJurors|BlinkRegistry)\.sol$/],
    lines: /credit|reward|fee|quorum|stake|Bound|reportGain|reportLoss|reviewed/i,
    check:
      "What does this cost an attacker who plays both sides, uses extra addresses, abstains or repeats a minimal call, " +
      "against what it gains? Evidence: an adversarial Foundry test and the Q13 threat row it touches.",
    sources: [
      { ref: "#109", note: "self-dealt markets nobody else traded farmed credit to the cap" },
      { ref: "#79", note: "the attack-cost bound overstated the security about fivefold" },
      { ref: "#88", note: "tiny top-ups delayed rewards; any first market marked a template reviewed" },
    ],
  },
  {
    id: "api-refuses-bad-input",
    title: "API routes refuse input that is malformed, unknown or claims too much",
    paths: [
      /^apps\/api\/src\/.*\.ts$/,
      /^packages\/application\/src\/(content|forecast|rfq|suggestions|identity|tx-)[^/]*\.ts$/,
      /^packages\/schemas\/src\/http\.ts$/,
    ],
    check:
      "For a malformed body, an unknown or oversized id, a fake hash, a reused idempotency key and someone else's " +
      "resource: is nothing stored or linked, and is the documented error returned? Evidence: route tests with those inputs.",
    sources: [
      { ref: "#144", note: "malformed JSON and wrapped specs were stored, leaving three markets INVALID_SPEC" },
      { ref: "#143", note: "a fake or zero transaction hash was accepted and tracked" },
      { ref: "#145", note: "a submission was replayed for a signature from another market" },
      { ref: "#106", note: "an uploaded page could link itself to any suggestion" },
    ],
  },
  {
    id: "strict-schema-release-order",
    title: "A response or manifest field change does not break deployed clients",
    paths: [/^packages\/schemas\/src\/(http|health|market-spec|protocol|read-api|deployment)[^/]*\.ts$/, /^packages\/client\/src\/.*\.ts$/],
    check:
      "The schemas are strict: can the released client and the built website parse the new answer, and the new client " +
      "the old API? Evidence: a test that parses both shapes, and the release order written in the pull request.",
    sources: [
      { ref: "#95", note: "a new field would have broken the whole market list on older clients" },
      { ref: "#120", note: "removing a field made the older client reject getConfig()" },
      { ref: "#85", note: "an older API and indexer could not load a manifest with the new field" },
    ],
  },
  {
    id: "public-claims-match-behaviour",
    title: "Status flags and public docs say what the system really does",
    paths: [/^apps\/web\/content\/docs\/.*\.md$/, /^apps\/api\/src\/.*\.ts$/, /^packages\/domain\/src\/modules\.ts$/],
    lines: /enabled|planned|status|never|always|cannot|is not/i,
    check:
      "Is each new or neighbouring claim or hardcoded flag true for the deployed generation, and do the sibling " +
      "outputs (raw markdown, llms.txt, OpenAPI) agree? Evidence: the contract line or the route behind each claim.",
    sources: [
      { ref: "#120", note: "the API said trading was off while markets traded" },
      { ref: "#123", note: "/architecture marked every module planned" },
      { ref: "#70", note: "the juror guide said a delay could not cause INVALID" },
      { ref: "#154", note: "a design doc and the demo script still described removed sample markets" },
    ],
  },
  {
    id: "outbound-credentials-and-fetch",
    title: "Outbound requests cannot leak credentials, reach private hosts or exhaust memory",
    paths: [
      /^packages\/adapters\/src\/allowlist-fetcher\.ts$/,
      /^packages\/domain\/src\/network-policy\.ts$/,
      /^examples\/(agents|llm-agent)\/src\/.*\.ts$/,
    ],
    lines: /fetch\(|https?\.request|lookup|BASE_URL|API_KEY|AUTH_TOKEN|RPC_URL|Accept-Encoding/,
    check:
      "Which host receives each secret, is the URL redacted from errors and transcripts, is the peer address checked " +
      "after the connection, and are the body size and decompression bounded? Evidence: tests against a stub server.",
    sources: [
      { ref: "#116", note: "a stored model token could go to another host; a keyed RPC URL appeared in transcripts" },
      { ref: "#105", note: "the fetcher allowed internal hosts and unbounded decompression" },
    ],
  },
  {
    id: "check-still-fails",
    title: "A changed check still runs, and still fails, where it is meant to",
    // The "Checks" paths of .github/CODEOWNERS; tests/reliability-checks.test.ts keeps a sample in step.
    paths: [
      /^\.github\/(workflows|actions)\//,
      /^\.github\/(CODEOWNERS|pull_request_template\.md)$/,
      /^scripts\/(check-|ci-plan\.|verify-plan|reliability-checks|review-checks|claude-review)/,
      /^tests\/(repo-conventions|check-changed|ci-plan|ci-workflow|verify-plan|reliability-checks)[^/]*\.ts$/,
      /^tests\/helpers\/ci-workflow\.ts$/,
      /^tests\/(claude-review|eslint|pr-description|toolchain|workflow-lint)\.test\.ts$/,
      /^eslint\.config\.mjs$/,
      /^tests\/(browser|alpha\/web-live|site-walk)\/playwright\.config\.ts$/,
      /^(REVIEW|AGENTS|CLAUDE|CONTRIBUTING)\.md$/,
      /^docs\/(VERIFICATION|AGENT_PROCESS)\.md$/,
      /^\.coderabbit\.yaml$/,
      // The skills are how-to guides and are fixed in the pull request that finds them wrong.
      /^\.claude\/(?!skills\/)/,
    ],
    check:
      "Show the check failing on a deliberate violation, and that CI does not skip it. If a path filter changed, do " +
      "both ignore lists in ci.yml still agree, and what now goes untested before the merge? A change to a check " +
      "goes in its own pull request, which the code owner approves (docs/VERIFICATION.md).",
    sources: [
      { ref: "#98", note: "the migration baseline check always skipped in CI's shallow checkout" },
      { ref: "#138", note: "pull requests never run the drill, so a broken expectation merged" },
      { ref: "#90", note: "the changed-test selector missed tests it should have run" },
    ],
  },
];

/**
 * The items `changes` trigger, in list order, with the triggering paths and, for an item with a
 * `lines` pattern, the first matching changed line.
 * @param {{ path: string, lines: string[] }[]} changes
 * @returns {{ check: Check, paths: string[], line: string | undefined }[]}
 */
export function matchingChecks(changes) {
  const matches = [];
  for (const check of checks) {
    const inScope = changes.filter((change) => check.paths.some((pattern) => pattern.test(change.path)));
    if (inScope.length === 0) continue;
    if (check.lines === undefined) {
      matches.push({ check, paths: inScope.map((change) => change.path), line: undefined });
      continue;
    }
    const pattern = check.lines;
    const hits = inScope.filter((change) => change.lines.some((line) => pattern.test(line)));
    if (hits.length === 0) continue;
    const line = hits[0].lines.find((text) => pattern.test(text));
    matches.push({ check, paths: hits.map((change) => change.path), line: line?.trim() });
  }
  return matches;
}

/**
 * The added and removed lines of a unified diff, by path, without the `+` and `-` markers. The
 * diff must use the a/ and b/ prefixes and no colour (review-checks.mjs passes the options).
 * @param {string} diff
 * @returns {Map<string, string[]>}
 */
export function changedLines(diff) {
  const byPath = new Map();
  let oldPath;
  let current;
  let inHunk = false;
  const name = (header, prefix) => {
    const target = header.slice(4).replace(/\t$/, "");
    return target === "/dev/null" ? undefined : target.replace(prefix, "");
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = undefined;
      current = undefined;
      inHunk = false;
    } else if (!inHunk && line.startsWith("--- ")) {
      oldPath = name(line, /^a\//);
    } else if (!inHunk && line.startsWith("+++ ")) {
      // A deleted file has no new name: its removed lines are filed under the old one.
      current = name(line, /^b\//) ?? oldPath;
      if (current !== undefined) byPath.set(current, []);
    } else if (line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && current !== undefined && (line.startsWith("+") || line.startsWith("-"))) {
      byPath.get(current).push(line.slice(1));
    }
  }
  return byPath;
}
