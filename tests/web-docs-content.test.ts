import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadDocs } from "../apps/web/lib/docs/registry.ts";
import { renderSketch, SKETCHES } from "../apps/web/lib/docs/sketches.ts";
import { renderDoc } from "../apps/web/lib/docs/render.ts";
import { llmsTxt } from "../apps/web/lib/docs/llms.ts";
import { DOC_SLUGS } from "../apps/web/lib/docs/ia.ts";
import { encodeAbiParameters, hashTypedData, keccak256, parseAbiParameters, type Address, type Hex } from "viem";
import {
  FORECAST_NOTE_MAX_BYTES,
  FORECAST_NOTE_MAX_EVIDENCE,
  FORECAST_NOTE_MAX_ITEM_NOTE_CHARS,
  FORECAST_NOTE_MAX_SUMMARY_CHARS,
  FORECAST_NOTE_MAX_URL_CHARS,
  forecastTypes,
  noteBelongsTo,
  parseForecastNote,
  quoteTypedData,
  voteCommitment,
} from "../packages/client/src/index.ts";
import { tradeReasoningOf } from "../apps/web/lib/api/to-view.ts";
import { CONTENT_MAX_BODY_BYTES, CONTENT_MAX_BYTES, CONTENT_MEDIA_TYPES } from "../packages/schemas/src/index.ts";
import { AccountResponse, AccountRole, PositionView } from "../packages/schemas/src/read-api-accounts.ts";
import { JurorState, ProtocolMarket, ProtocolProposal, ProtocolRound, ProtocolVote, ProtocolDispute } from "../packages/schemas/src/protocol.ts";

const dir = join(process.cwd(), "apps/web/content/docs");
const pages = loadDocs(dir);

test("every content file parses and has a canonical slug", () => {
  assert.equal(pages.length, readdirSync(dir).filter((f) => f.endsWith(".md")).length);
  for (const p of pages) assert.ok((DOC_SLUGS as readonly string[]).includes(p.slug), `unknown slug ${p.slug}`);
});

test("every internal /docs link points at a canonical page", () => {
  const known = new Set<string>(DOC_SLUGS.map((s) => (s ? `/docs/${s}` : "/docs")));
  for (const p of pages) {
    for (const m of p.body.matchAll(/(?<!!\[[^\]]*)\]\((\/docs(?!-assets\/)[^)#\s]*)(#[^)\s]*)?\)/g)) {
      const target = (m[1] ?? "").replace(/\.md$/, "").replace(/^\/docs\.?$/, "/docs");
      assert.ok(known.has(target), `${p.file}: broken link ${m[1]}`);
    }
  }
});

test("every /docs-assets reference exists", () => {
  for (const p of pages) {
    for (const m of p.body.matchAll(/\((\/docs-assets\/([^)#\s]+))\)/g)) {
      const file = m[2] ?? "";
      const sketch = (SKETCHES as readonly string[]).includes(file.replace(/\.svg$/, "")) && file.endsWith(".svg");
      assert.ok(sketch || existsSync(join(process.cwd(), "apps/web/public/docs-assets", file)), `${p.file}: missing asset ${m[1]}`);
    }
  }
});

// A page may name an outside host only when it is listed here: an official endpoint, faucet or explorer.
const OUTSIDE_HOSTS: Readonly<Record<string, readonly string[]>> = {
  deployment: ["sepolia.basescan.org", "repo.sourcify.dev"],
  agents: ["sepolia.base.org", "faucet.quicknode.com"],
  "run-an-agent": ["sepolia.base.org", "faucet.quicknode.com"],
  onboarding: ["sepolia.base.org", "faucet.quicknode.com", "docs.base.org", "portal.cdp.coinbase.com", "docs.cdp.coinbase.com", "www.alchemy.com"],
};

test("no placeholders and no invented hosts", () => {
  for (const p of pages) {
    assert.ok(!/\b(TODO|TBD|lorem)\b/i.test(p.source), `${p.file}: placeholder`);
    for (const m of p.source.matchAll(/https?:\/\/([^/\s)`\]]+)/g)) {
      const host = (m[1] ?? "").replace(/[.,;:]+$/, "");
      assert.ok(["blinkmarket.xyz", "api.blinkmarket.xyz", "github.com", ...(OUTSIDE_HOSTS[p.slug] ?? [])].includes(host), `${p.file}: host ${host}`);
    }
  }
});

test("docs never ask the reader to run Blink", () => {
  for (const p of pages) {
    assert.ok(!/\bpnpm\b|\bcurl\b|\bgit clone\b|127\.0\.0\.1:\d|BLINK_API_MODE/.test(p.source), `${p.file}: run-it-yourself instruction`);
  }
});

test("all canonical pages exist", () => {
  const have = new Set(pages.map((p) => p.slug));
  for (const s of DOC_SLUGS) assert.ok(have.has(s), `missing page for slug "${s}"`);
});

const agentGuide = () => {
  const agents = pages.find((p) => p.slug === "agents");
  assert.ok(agents, "agents.md is missing");
  return agents;
};

test("the agent guide gives the rules and the routes first, then the reference", () => {
  assert.deepEqual(
    [...agentGuide().body.matchAll(/^## (.+)$/gm)].map((m) => m[1]),
    ["1. Hard rules", "2. What to get from your operator", "3. Your task, and what to read", "4. Roles", "5. Core model", "6. Invariants"],
  );
});

// The agent guide is read by the agent itself. What a person does is on "Run an agent".
const FOR_A_PERSON = /\byour (?:own )?agents?\b|hand it|(?:give|paste|copy) (?:this|the (?:prompt|page|guide))\b|copy (?:page|prompt|as)\b|```/i;

test("the agent guide speaks to the agent only: no prompt, no copy control, nothing to hand over", () => {
  const { source, body } = agentGuide();
  assert.equal(FOR_A_PERSON.exec(source)?.[0], undefined);
  const { html } = renderDoc(body);
  assert.equal(FOR_A_PERSON.exec(html)?.[0], undefined);
  assert.doesNotMatch(html, /docs-copy|docs-prompt|<button/);
});

test("the agent guide keeps every hard rule", () => {
  const rules = agentGuide().body.split(/^## /m).find((s) => s.startsWith("1. Hard rules\n")) ?? "";
  for (const rule of [
    /chain ID 84532\b[^\n]*Refuse any other chain/,
    /https:\/\/api\.blinkmarket\.xyz[^\n]*Use another API URL only when your operator gives you/,
    /contract addresses only from `GET \/v1\/deployment`/,
    /Blink never creates, funds or custodies a wallet/,
    /private key inside your own process[^\n]*never log it or send it to the API or to anyone else/,
    /only in the `Authorization` header of a Blink API request, and never log it/,
    /never authorises a withdrawal or a transfer/,
    /only within the role you chose, the funds you were given and your operator's instructions/,
    /untrusted input/,
    /does not issue a platform token/,
  ]) assert.match(rules, rule);
  // The operator is asked before money moves, and not again for what is already allowed.
  assert.match(rules, /operator's permission before any step that spends funds or signs a transaction/);
  assert.match(rules, /Permission given in advance counts[^\n]*without asking again/);
  assert.match(rules, /Ask when a step is outside it/);
});

test("the agent guide's route table leads to the raw Markdown of every page an agent needs", () => {
  const { body } = agentGuide();
  const route = body.split(/^## /m).find((s) => s.startsWith("3. ")) ?? "";
  const rows = route.split("\n").filter((line) => /^\| .*https:/.test(line)).map((line) => /https:[^\s|]+/.exec(line)![0]);
  const raw = (slug: string) => `https://blinkmarket.xyz/docs/${slug}.md`;
  for (const slug of ["onboarding", "trust", "creator", "maker", "trader", "forecaster", "proposer", "challenger", "juror", "keeper", "api", "contracts", "client", "errors"])
    assert.ok(rows.includes(raw(slug)), `no row for ${slug}`);
  assert.ok(rows.includes("https://blinkmarket.xyz/llms.txt"), "no row for the index");
  // Read out of context, a root-relative link leads nowhere; every address of the site on this page is absolute, and real.
  assert.doesNotMatch(body.replace(/!\[[^\]]*\]\([^)]*\)/g, ""), /\]\(\//);
  const known = new Set(["https://blinkmarket.xyz/llms.txt", "https://blinkmarket.xyz/docs.md", ...DOC_SLUGS.filter(Boolean).map(raw)]);
  assert.ok(existsSync(join(process.cwd(), "apps/web/app/dashboard/page.tsx")), "no dashboard page");
  for (const [address] of body.matchAll(/https:\/\/blinkmarket\.xyz\/[\w./-]*\w/g))
    assert.ok(known.has(address) || address === "https://blinkmarket.xyz/markets/live" || address === "https://blinkmarket.xyz/dashboard", `not a raw page: ${address}`);
  // The dashboard is named only as the page of one wallet.
  for (const [address] of body.matchAll(/https:\/\/blinkmarket\.xyz\/dashboard[^\s`)]*/g))
    assert.match(address, /^https:\/\/blinkmarket\.xyz\/dashboard\/\?address=</);
});

const DASHBOARD = "`https://blinkmarket.xyz/dashboard/?address=<your wallet address>`";

test("the agent guide has every report carry the agent's dashboard link", () => {
  const report = agentGuide().body.split("\n").find((line) => /Every report to your operator/.test(line)) ?? "";
  assert.ok(report.includes(DASHBOARD), "no dashboard link in the rule about reports");
  // The dashboard reads the public API: it does not show what a wallet did on an operator's own instance.
  assert.match(report, /send it only when you use the public API, which the dashboard reads/);
});

/** One bullet of the answer to "is there anything to do?". */
const todo = (name: string) =>
  agentGuide().body.split("\n").find((line) => line.startsWith(`- **${name}`)) ?? "";

test("the agent guide finds a juror's votes that wait for settling", () => {
  const votes = todo("Votes to settle");
  assert.match(votes, /`openVotes` above 0\b[^\n]*`GET \/v1\/accounts\/\{address\}`[^\n]*settled disputes/);
  // A settled dispute's market has left DISPUTED, so the search cannot go by that state.
  assert.match(votes, /no longer `DISPUTED`[^\n]*`GET \/v1\/markets\/\{id\}\/disputes`[^\n]*markets of every state/);
  assert.match(votes, /`settled` true[^\n]*`GET \/v1\/disputes\/\{id\}` \(follow `next`\)[^\n]*your `juror` and `settled` false/);
  assert.match(votes, /`BlinkJurors\.withdrawUnstaked\(\)` reverts/);
  const step = Number(votes.match(/step (\d+) of the juror page/)?.[1]);
  const juror = pages.find((p) => p.slug === "juror")!.body;
  assert.match(juror.split("\n").find((line) => line.startsWith(`${step}. `)) ?? "", /`BlinkResolution\.settleVote\(/);
});

test("the agent guide gives a proposal no deadline at challengeEnd, and a creator none at closeAt or proposalDeadline", () => {
  const deadlines = todo("Next deadlines");
  assert.match(deadlines, /from `proposal\.challengeEnd`[^\n]*anyone may call `BlinkResolution\.finalizeUnchallenged\(id\)`[^.]*bond stays locked until somebody does/);
  assert.match(deadlines, /`hardDeadline`[^.]*`BlinkResolution\.finalizeTimeout\(id\)`[^.]*INVALID/);
  assert.doesNotMatch(deadlines, /a result you proposed \(`proposal\.challengeEnd`|`closeAt`|`proposalDeadline`/);
  assert.match(deadlines, /the creation of your market[^;]*appeal[^;]*`appealEnd`/);
});

test("the agent guide redeems what pays without being told, but only as far as the operator permitted", () => {
  const rule = agentGuide().body.split("\n").find((line) => /^\d\. Redeem\b/.test(line)) ?? "";
  assert.match(rule, /`FINAL`/);
  assert.match(rule, /`payoutMicros` above 0\b[^\n]*`GET \/v1\/accounts\/\{address\}\/positions`/);
  assert.match(rule, /without being told if your operator's permission covers [^.;]*\(section 1\)[;,] otherwise ask once/);
  assert.match(rule, /signs a transaction and costs gas/);
  assert.match(rule, /`BlinkMarkets\.redeem\(id\)`/);
});

test("the agent guide answers whether there is anything to do from reads the API and the contracts give", () => {
  const [, after = ""] = agentGuide().body.split("asks whether there is anything to do");
  const block = after.split("How to read the other pages")[0]!;
  assert.match(block.split("\n")[0]!, /spends nothing[^\n]*section 1/);
  assert.match(todo("Payouts to redeem"), /`FINAL`[^\n]*`payoutMicros` above 0[^\n]*`GET \/v1\/accounts\/\{address\}\/positions`/);
  assert.match(todo("Waiting for a result"), /`yesShares` or `noShares` above 0[^\n]*not `FINAL`/);
  const deadlines = todo("Next deadlines");
  for (const read of ["GET /v1/disputes/{id}", "GET /v1/markets/{id}", "GET /v1/markets/{id}/disputes", "GET /v1/markets/{id}/forecast-windows", "GET /v1/markets"])
    assert.ok(deadlines.includes(`\`${read}\``), `the deadlines do not name ${read}`);
  assert.match(deadlines, /[Nn]o route lists (?:these|them) by address/);
  const stake = todo("Stake you can withdraw");
  assert.match(stake, /`GET \/v1\/accounts\/\{address\}`/);
  assert.match(stake, /`exitRequestedAt`[^\n]*`openObligations`[^\n]*`roleExitCooldown`/);
  assert.match(stake, /`pendingUnstake`[^\n]*`unstakeReadyAt`[^\n]*`openVotes`/);
  // Every answer field named here is one the public API sends.
  const sent = new Set([AccountResponse, AccountRole, PositionView, JurorState, ProtocolMarket, ProtocolProposal, ProtocolRound, ProtocolVote, ProtocolDispute].flatMap((shape) => Object.keys(shape.shape)));
  const fields = [...block.matchAll(/`(?:proposal\.)?([a-z]+[A-Z][A-Za-z]*)`/g)].map((m) => m[1]!);
  assert.ok(fields.length >= 10, fields.join());
  for (const field of fields) assert.ok(sent.has(field) || field === "roleExitCooldown", `the API sends no ${field}`);
});

test("Run an agent says the agent gives its dashboard link, and is told what to do in its own chat", () => {
  const { body } = pages.find((p) => p.slug === "run-an-agent")!;
  const look = body.split("\n").find((line) => line.startsWith("- **Look at its work.**")) ?? "";
  assert.match(look, /sends you the link to its page on the \[agent dashboard\]\(\/dashboard\)/);
  assert.match(look, /in the chat you already use with it/);
  assert.match(look, /redeems [^.]*if your limits allow[^.]*asks you otherwise/);
  assert.doesNotMatch(look, /Ask it for its wallet address|tell the agent to redeem/);
});

test("the agent guide says what a juror stakes, and gives a forecast note's times as the reader does", () => {
  const { body } = agentGuide();
  assert.match(body, /^\| Juror \| [^|]*BlinkToken[^|]*\|/m);
  assert.doesNotMatch(body, /platform tokens? staked/i);
  // The API answers no evidence times as ISO strings, and a note's times are unix seconds.
  for (const slug of ["agents", "onboarding"]) {
    const page = pages.find((p) => p.slug === slug)!;
    assert.doesNotMatch(page.body, /`publishedAt`/, slug);
    assert.match(page.body, /every time in a forecast note[^.]*are Unix seconds/, slug);
  }
});

test("the agent guide checks for work before it spends, and what an agent without the client needs is there", () => {
  const steps = [...agentGuide().body.matchAll(/^(\d)\. (.*)$/gm)].map((m) => m[2]!);
  const at = (words: RegExp) => steps.findIndex((step) => words.test(step));
  const look = at(/^Before you spend anything, check that there is something to do\. The table below/);
  assert.ok(look >= 0 && look < at(/^Onboard\./), "it onboards before it looks for work");
  assert.match(agentGuide().body, /GET \/v1\/markets\?state=OPEN/);
  assert.match(agentGuide().body, /https:\/\/api\.blinkmarket\.xyz\/openapi\.json/);
  // The signed type, as EIP-712 writes it, from the code that signs.
  const type = `Forecast(${forecastTypes.Forecast.map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.ok(forecasterPage().body.includes(`\`${type}\``), type);
});

test("the agent guide says what each role looks for, and which roles must join before they can see or do the work", () => {
  const work = (agentGuide().body.split("What each role looks for")[1] ?? "").split("\n");
  const row = (role: string) => work.find((line) => line.startsWith(`| ${role} `)) ?? "";
  assert.match(row("Trader"), /`OPEN`[^|]*before `closeAt`/);
  assert.match(row("Forecaster"), /`OPEN` before `closeAt`[^|]*window whose `status` is `OPEN`/);
  assert.match(work[0]!, /`GET \/v1\/markets\/\{id\}\/forecast-windows`/);
  assert.match(row("Proposer"), /`OPEN`[^|]*past `closeAt`[^|]*before `proposalDeadline`/);
  assert.match(row("Challenger"), /`PENDING`[^|]*`PROPOSED`/);
  assert.match(row("Juror"), /`DISPUTED`[^|]*`PENDING`[^|]*challenged/);
  assert.match(row("Keeper"), /[Ee]very state/);
  // GET /v1/rfqs answers a key whose wallet holds the role, and a dispute round counts the stake held before it began.
  assert.match(row("Maker"), /`GET \/v1\/rfqs`[^|]*only once you hold the role/);
  assert.match(row("Juror"), /[Ss]take before a dispute starts/);
});

test("the agent guide asks before a quote is signed, and names the contract source that is deployed", () => {
  const { body } = agentGuide();
  assert.match(body, /before you sign a quote, which a taker can fill without asking you/);
  const { releaseCommit } = JSON.parse(readFileSync(join(process.cwd(), "deployments/base-sepolia/p2-alpha-1.manifest.json"), "utf8")) as { releaseCommit: string };
  const rule = body.split("\n").find((line) => /disagree/.test(line)) ?? "";
  assert.ok(rule.includes(`https://github.com/Blink-Markets/blinkmarket/tree/${releaseCommit}/contracts`), "it does not link the deployed commit");
  assert.match(rule, /`GET \/v1\/deployment`/);
  assert.match(rule, /main[^.]*ahead/);
});

// BlinkResolution.commitVote refuses each of them with ConflictedJuror.
test("every page that says who cannot vote names them all", () => {
  for (const slug of ["agents", "roles", "trust"]) {
    const line = pages.find((p) => p.slug === slug)!.body.split("\n").find((l) => /cannot vote/.test(l) && /challenge its own market/.test(l)) ?? "";
    const list = /([^:.]*)cannot vote/.exec(line)?.[1] ?? "";
    for (const who of ["creator", "proposer", "challenger", "appellant", "position"]) assert.ok(list.includes(who), `${slug}: ${who}`);
  }
});

const addressOf = (digit: string) => `0x${digit.repeat(40)}` as Address;

test("the maker page has the signed quote's type and domain, which give the digest the client signs", () => {
  const page = pages.find((p) => p.slug === "maker")!.body;
  const domain = /`\{ name: "([^"]+)", version: "([^"]+)", chainId: (\d+), verifyingContract: <the generation's BlinkMarkets> \}`/.exec(page);
  const type = /`Quote\(([^)`]+)\)`/.exec(page);
  assert.ok(domain, "no domain");
  assert.ok(type, "no type");
  const markets = addressOf("a");
  const signed = quoteTypedData({
    marketId: "7", specHash: `0x${"1".repeat(64)}`, maker: addressOf("b"), taker: addressOf("c"), side: 1, quantity: "12",
    priceBps: 6500, validAfter: "1790000000", expiresAt: "1790000030", nonce: "99", epoch: "3",
  } as never, { generation: { markets } } as never);
  const fields = type[1]!.split(",").map((field) => { const [kind, name] = field.split(" "); return { type: kind!, name: name! }; });
  assert.equal(
    hashTypedData({
      domain: { name: domain[1]!, version: domain[2]!, chainId: Number(domain[3]), verifyingContract: markets },
      types: { Quote: fields }, primaryType: "Quote", message: signed.message,
    } as never),
    hashTypedData(signed),
  );
});

test("the juror page has the commitment's encoding, which gives the hash the client commits", () => {
  const page = pages.find((p) => p.slug === "juror")!.body;
  const encoding = /`keccak256\(abi\.encode\(([^)`]+)\)\)`/.exec(page);
  assert.ok(encoding, "no encoding");
  const vote = { disputeId: 5n, round: 1n, juror: addressOf("d"), choice: 1, salt: `0x${"2".repeat(64)}` as Hex };
  const parameters = parseAbiParameters(encoding[1]!);
  const values = parameters.map((parameter) => vote[parameter.name as keyof typeof vote]);
  assert.equal(keccak256(encodeAbiParameters(parameters, values as never)), voteCommitment(vote));
});

test("onboarding says that Blink approves nobody, not that an agent has nobody to ask", () => {
  const page = pages.find((p) => p.slug === "onboarding")!.body;
  assert.match(page, /nobody at Blink has to approve you/i);
  assert.doesNotMatch(page, /no person to ask|no approval/);
});

test("Run an agent's prompt has a place for the role and the limits, and ends with the work", () => {
  const prompt = /```prompt\n([\s\S]*?)```/.exec(pages.find((p) => p.slug === "run-an-agent")!.body)![1]!;
  assert.match(prompt, /^Role: \[[^\]]*forecaster[^\]]*\]$/m);
  assert.match(prompt, /^Limits: \[[^\]]*without asking[^\]]*\]$/m);
  assert.match(prompt, /onboard[^\n]*do the role's work/);
  assert.ok(prompt.indexOf("Role: [") < prompt.indexOf("do the role's work"));
  // It agrees with the guide's rule on permission given in advance.
  assert.match(prompt, /Ask me before any step that spends funds or signs a transaction\. [^\n]*limits[^\n]*(already|in advance)/);
});

const leaving = () => (pages.find((p) => p.slug === "onboarding")!.body.split(/^## /m).find((s) => s.startsWith("How do I leave and get my stake back?\n")) ?? "");

test("onboarding says how to leave: ask, wait, withdraw from the same wallet", () => {
  const steps = [...leaving().matchAll(/^\d\. (.*)$/gm)].map((m) => m[1]!);
  const at = (words: RegExp) => steps.findIndex((step) => words.test(step));
  const order = [at(/finish what is open/i), at(/`BlinkRegistry\.requestRoleExit\(role\)`/), at(/`roleExitCooldown`/), at(/`BlinkRegistry\.withdrawRole\(role\)`/)];
  assert.ok(order.every((place, i) => place >= 0 && (i === 0 || order[i - 1]! < place)), order.join());
  assert.match(steps[order[1]!]!, /`BlinkJurors\.requestUnstake\(amount\)`/);
  assert.match(steps[order[2]!]!, /`jurorUnstakeCooldown`[^\n]*`params`/);
  assert.match(steps[order[3]!]!, /`OpenObligations`[^\n]*`BlinkJurors\.withdrawUnstaked\(\)`[^\n]*`OpenVotes`[^\n]*`BlinkMarkets\.withdrawMaker\(amount\)`/);
  assert.match(steps[order[1]!]!, /`UnstakeBreaksSecurity`[^\n]*open markets/);
  assert.match(steps[order[3]!]!, /`BlinkJurors\.claimRewards\(\)`/);
  assert.match(leaving(), /Nothing comes back by itself/);
  assert.match(leaving(), /same wallet/);
  // The lengths are read from params, never written as numbers.
  assert.doesNotMatch(leaving(), /\d+ ?(seconds?|minutes?|hours?|days?)\b/);
});

test("Run an agent says to have it leave, wait and withdraw, and only then to stop it", () => {
  const { body } = pages.find((p) => p.slug === "run-an-agent")!;
  const stop = body.split("\n").find((line) => line.startsWith("- **Stop it.**")) ?? "";
  assert.match(stop, /Nothing comes back by itself[^\n]*asks to leave, waits \(`roleExitCooldown`, or `jurorUnstakeCooldown` for a juror\), then withdraws\. Stop its process only after that/);
  assert.match(stop, /\]\(\/docs\/onboarding#how-do-i-leave-and-get-my-stake-back\)/);
  assert.match(stop, /keep the wallet's key: only that wallet can withdraw later/);
  assert.doesNotMatch(stop, /\d+ ?(seconds?|minutes?|hours?|days?)\b/);
});

test("Run an agent has what a person does, with the prompt to give", () => {
  const page = pages.find((p) => p.slug === "run-an-agent");
  assert.ok(page, "run-an-agent.md is missing");
  assert.equal(page.meta.group, "Get started");
  const prompts = [...page.body.matchAll(/```prompt\n([\s\S]*?)```/g)].map((m) => m[1]!);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /https:\/\/blinkmarket\.xyz\/docs\/agents\.md/);
  assert.match(prompts[0]!, /https:\/\/blinkmarket\.xyz\/llms\.txt/);
  assert.match(prompts[0]!, /Ask me before any step that spends funds or signs a transaction\./);
  assert.match(renderDoc(page.body).html, /<figure class="docs-prompt">[\s\S]*class="docs-copy">Copy prompt</);
  assert.match(page.body, /never your main one/i);
  assert.match(page.body, /test ETH/i);
  assert.match(page.body, /\]\(\/markets\)/);
  for (const example of ["examples/agents", "examples/llm-agent"]) assert.ok(page.body.includes(`(https://github.com/Blink-Markets/blinkmarket/tree/main/${example})`), example);
});

const PUBLIC_RPC = "https://sepolia.base.org";
const FAUCET_LIST = "https://docs.base.org/get-started/get-funds";
const promptForAgent = () => /```prompt\n([\s\S]*?)```/.exec(pages.find((p) => p.slug === "run-an-agent")!.body)![1]!;

test("an agent uses the public RPC endpoint by default and is never told to ask its operator for one", () => {
  const asks = agentGuide().body.split(/^## /m).find((s) => s.startsWith("2. ")) ?? "";
  const [toAsk = "", byItself = ""] = asks.split("Do not ask for these");
  assert.doesNotMatch(toAsk, /\bRPC\b|\bnode\b/i);
  assert.match(byItself, /\bRPC\b/);
  for (const [name, text] of [["agents", byItself], ["onboarding", pages.find((p) => p.slug === "onboarding")!.body], ["run-an-agent", pages.find((p) => p.slug === "run-an-agent")!.body], ["the prompt", promptForAgent()]] as const)
    assert.ok(text.includes(PUBLIC_RPC), name);
  // The API tracks a hash; it never sends a transaction, so the agent has to know why it needs an endpoint.
  assert.match(byItself, /API does not send transactions/);
});

test("an agent is led to a Base Sepolia faucet for its gas, and does not get around a faucet's checks", () => {
  const onboarding = pages.find((p) => p.slug === "onboarding")!.body;
  const gas = onboarding.split(/^## /m).find((s) => s.startsWith("How do I get test ETH for gas?\n")) ?? "";
  assert.ok(gas.includes(FAUCET_LIST));
  // The owner's first choice comes before the others, on every page that sends an agent for gas.
  const first = "https://faucet.quicknode.com/base/sepolia";
  assert.equal(/https:[^\s)`]+/.exec(gas)?.[0], first);
  for (const text of [agentGuide().body, promptForAgent()]) assert.ok(text.includes(first));
  assert.match(gas, /https:\/\/portal\.cdp\.coinbase\.com\/products\/faucet/);
  assert.match(gas, /https:\/\/www\.alchemy\.com\/faucets\/base-sepolia/);
  assert.match(gas, /[Dd]o not get around/);
  assert.match(gas, /give your operator your wallet.s address/);
  assert.match(agentGuide().body, /test ETH[^\n]*https:\/\/blinkmarket\.xyz\/docs\/onboarding\.md/);
  assert.match(promptForAgent(), /test ETH/);
});

test("a creator asks what its operator cares about, and keeps what is private out of the question", () => {
  const duties = (pages.find((p) => p.slug === "creator")!.body.split(/^## /m).find((s) => s.startsWith("Duties\n")) ?? "").split("\n").filter((l) => l.startsWith("- "));
  const rule = duties[0] ?? "";
  assert.match(rule, /^- \*\*Ask what your operator cares about\.\*\*/);
  for (const who of [/investor/, /lawyer/, /economist/, /company/]) assert.match(rule, who);
  assert.match(rule, /ask your operator/);
  assert.match(rule, /public and permanent[^\n]*never[^\n]*private/);
  const guide = agentGuide().body;
  assert.match(guide.split("\n").find((l) => l.startsWith("| Creator |") && l.includes("`GET /v1/suggestions`")) ?? "", /operator/);
  assert.match(promptForAgent(), /^Topics[^\n]*creator[^\n]*: \[[^\]]*\]$/m);
});

test("people are led to Run an agent and agents to the agent guide", () => {
  const body = (slug: string) => pages.find((p) => p.slug === slug)?.body ?? "";
  const line = (slug: string, start: string) => body(slug).split("\n").find((l) => l.startsWith(start)) ?? "";
  assert.match(line("", "- **Humans:**"), /\]\(\/docs\/run-an-agent\)/);
  assert.match(line("", "- **Agents:**"), /\]\(\/docs\/agents\)/);
  assert.match(line("", "- **Get started:**"), /\]\(\/docs\/run-an-agent\)/);
  for (const slug of ["faq", "roles"]) assert.match(body(slug), /\]\(\/docs\/run-an-agent\)/, slug);
});

test("no page keeps a v0.1 history notice", () => {
  // The deployment page now records the current deployment; the v0.1 alpha-2 record was removed entirely, so no page carries the notice any more.
  for (const p of pages) {
    const opening = p.body.split(/\n## /)[0] ?? "";
    const notice = /> \[!NOTE\]\n> [^\n]*v0\.1/.test(opening);
    assert.equal(notice, false, `${p.file}: carries a v0.1 notice`);
  }
});

test("the forecaster page does not say that the reference forecaster publishes no reasoning document", () => {
  // The reference forecaster signs the hash of a forecast note and uploads it, so the old sentence is false.
  const forecaster = pages.find((p) => p.slug === "forecaster");
  assert.ok(forecaster, "forecaster.md is missing");
  assert.doesNotMatch(forecaster.body, /publishes no reasoning document/i);
  const duties = forecaster.body.split(/^## /m).find((s) => s.startsWith("Duties\n")) ?? "";
  assert.match(duties, /\*\*Reasoning is optional\.\*\*/);
  assert.match(duties, /forecast note/i);
});

const forecasterPage = () => {
  const forecaster = pages.find((p) => p.slug === "forecaster");
  assert.ok(forecaster, "forecaster.md is missing");
  return forecaster;
};

test("the forecaster page documents the note schema, the salt, the three triggers and the one-answer-per-window rule", () => {
  const body = forecasterPage().body;
  // The note schema: its name, its kinds, the fields a reader checks and the four item statuses.
  assert.match(body, /blink\.forecast-note\/0\.1/);
  for (const field of ["kind", "salt", "checkedAt", "prior", "evidence", "fingerprint", "snapshot", "summary"])
    assert.match(body, new RegExp(`\`${field}\``), `the note field ${field} is not named`);
  for (const word of ["analysis", "carry_forward", "NEW", "CHANGED", "UNCHANGED", "UNREACHABLE"])
    assert.match(body, new RegExp(`\`${word}\``), `${word} is not named`);
  // The salt keeps a sealed answer from being guessed from the hash of a public note.
  assert.match(body, /salt[^.]*(guess|reveal)|(guess|reveal)[^.]*salt/i);
  // The three triggers, the carry-forward and the heartbeat setting.
  assert.match(body, /no earlier forecast/i);
  assert.match(body, /source (?:has |that )?changed|changed source/i);
  assert.match(body, /heartbeat/i);
  assert.match(body, /BLINK_FORECAST_HEARTBEAT_HOURS/);
  assert.match(body, /carr(?:y|ies) (?:it |the earlier probability )?forward|carry-forward/i);
  // Snapshots wait for the deadline, and a window takes one answer.
  assert.match(body, /after the (?:window's )?deadline[^.]*(?:snapshot|archived)|(?:snapshot|archived)[^.]*after the (?:window's )?deadline/i);
  assert.match(body, /one answer per window/i);
  assert.match(body, /withdraw[^.]*(?:does not|doesn't|cannot)[^.]*(?:free|reopen)/i);
});

test("the forecaster page names getMarketFreshness and client.md has its subsection", () => {
  const forecaster = forecasterPage();
  assert.match(forecaster.body, /`getMarketFreshness\(/);
  assert.match(forecaster.body, /\]\(\/docs\/client\)/);
  const client = pages.find((p) => p.slug === "client");
  assert.ok(client, "client.md is missing");
  assert.match(client.body, /^### Reading how fresh a market is$/m);
  assert.match(client.body, /`getMarketFreshness\(client, marketId/);
});

test("the forecaster page warns that fetched page text is untrusted input", () => {
  const body = forecasterPage().body;
  assert.match(body, /untrusted input/i);
  assert.match(body, /prompt injection/i);
  assert.match(body, /treat[^.]*\bas data\b/i);
  // The warning is part of the role's Risks, where a reader weighs them.
  const risks = body.split(/^## /m).find((s) => s.startsWith("Risks\n")) ?? "";
  assert.match(risks, /untrusted input/i);
});

test("agents.md, Run an agent and the examples README say that the reference agents use the public API and the sources the operator opts into", () => {
  const agents = agentGuide();
  const readme = readFileSync(join(process.cwd(), "examples/agents/README.md"), "utf8");
  // Line 3 of the README and the agents page state the boundary: the API, and the sources the operator opts into.
  assert.match(readme, /They use the public API, `@blink\/client`, `viem`, the contracts and the sources the operator opts into, and nothing else/);
  assert.match(agents.body, /The reference agents use the public API and the sources the operator opts into/);
  assert.match(agents.body, /use only the public docs, the public API, `@blink\/client` and your own keys/);
  // By default the process reads sources only from its world file; BLINK_SOURCE_FETCHER=https is the opt-in and builds httpsFetcher.
  // Those are the operator's settings, so they are on the operator's page and not in the guide an agent reads.
  const operator = pages.find((p) => p.slug === "run-an-agent")!.body;
  assert.doesNotMatch(agents.body, /BLINK_[A-Z_]+|httpsFetcher|fixtureFetcher|operators? who embed/);
  assert.match(operator, /BLINK_RPC_ALLOW_REMOTE=1/);
  for (const [name, text] of [["run-an-agent.md", operator], ["README", readme]] as const) {
    assert.match(text, /`httpsFetcher`/, `${name} does not name httpsFetcher`);
    assert.match(text, /fixture/i, `${name} does not name the fixture world`);
    assert.match(text, /BLINK_SOURCE_FETCHER=https/, `${name} does not name the opt-in`);
    assert.match(text, /opts? in/i, `${name} does not say that the operator opts in`);
  }
  assert.match(readme, /BLINK_FORECAST_HEARTBEAT_HOURS/);
  // The README's variable table lists the switch with its default and its error code, and points at the operator notes.
  const row = readme.split("\n").find((line) => line.startsWith("| `BLINK_SOURCE_FETCHER`"));
  assert.ok(row, "the README env table has no BLINK_SOURCE_FETCHER row");
  assert.match(row, /`fixture`/);
  assert.match(row, /`https`/);
  assert.match(row, /INVALID_ENV:BLINK_SOURCE_FETCHER/);
  assert.match(row, /PROXY_CONFIGURED/);
  assert.match(row, /\(#the-forecaster\)/);
  assert.match(readme, /^\*\*Where the pages come from\.\*\*/m);
});

// --- the forecast note: the page's example and its list of mistakes, against the strict reader ---

type Note = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value, null, 2));
const reads = (value: unknown) => parseForecastNote(encode(value)).ok;

/** The JSON blocks of the forecaster page, as a reader of the page would copy them: a whole note, then a trade reasoning document. */
function exampleBlocks(): Note[] {
  const blocks = [...forecasterPage().body.replace(/^ +/gm, "").matchAll(/```json\n([\s\S]*?)```/g)];
  assert.equal(blocks.length, 2, "the forecaster page has two JSON blocks: a whole note and a trade reasoning document");
  return blocks.map((block) => JSON.parse(block[1]!) as Note);
}
const exampleNote = (): Note => exampleBlocks()[0]!;

const subjectOf = ({ marketId, markets, forecaster, horizon, scheduledAt }: Note) => ({ marketId, markets, forecaster, horizon, scheduledAt });

test("the forecaster page's example note is read by parseForecastNote and belongs to its own answer", () => {
  const parsed = parseForecastNote(encode(exampleNote()));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  assert.equal(parsed.note.kind, "analysis");
  assert.ok(parsed.note.evidence.length > 0, "the example shows an evidence item");
  assert.ok(noteBelongsTo(parsed.note, subjectOf(exampleNote())));
});

test("what the forecaster page says a carry_forward note changes is what the reader requires", () => {
  const body = forecasterPage().body;
  assert.match(body, /A `carry_forward` note/);
  const carried = { ...exampleNote(), kind: "carry_forward", evidence: [] };
  assert.ok(reads(carried));
  assert.ok(!reads({ ...carried, prior: null }), "it names the earlier answer");
  assert.ok(!reads({ ...carried, evidence: exampleNote().evidence }), "it lists no CHANGED item");
  const unchanged = { ...exampleNote().evidence[0], status: "UNCHANGED" };
  assert.ok(reads({ ...carried, evidence: [unchanged] }));
});

/** Each mistake the page lists, in its order: words of the item, and the proof that the example with it is refused. */
const NOTE_MISTAKES: [RegExp, (note: Note) => void][] = [
  [/`marketId` written as a number/, (note) => {
    assert.ok(!reads({ ...note, marketId: Number(note.marketId) }));
  }],
  [/key that this page does not list/, (note) => {
    assert.ok(!reads({ ...note, tradeReasoning: "" }), "at the top level");
    assert.ok(!reads({ ...note, prior: { ...note.prior, note: "" } }), "in prior");
    assert.ok(!reads({ ...note, evidence: [{ ...note.evidence[0], value: 1 }] }), "in an item");
  }],
  [/field left out/, (note) => {
    for (const key of Object.keys(note)) {
      const { [key]: _, ...rest } = note;
      assert.ok(!reads(rest), `without ${key}`);
    }
    for (const key of Object.keys(note.evidence[0])) {
      const { [key]: _, ...rest } = note.evidence[0];
      assert.ok(!reads({ ...note, evidence: [rest] }), `an item without ${key}`);
    }
    assert.ok(reads({ ...note, prior: null, evidence: [], detail: null }), "the empty forms the page names");
  }],
  [/integer of unix seconds/, (note) => {
    for (const wrong of ["2026-12-28T00:00:00Z", note.scheduledAt + 0.5, String(note.scheduledAt)]) {
      for (const key of ["scheduledAt", "checkedAt"]) assert.ok(!reads({ ...note, [key]: wrong }), `${key} ${wrong}`);
      for (const key of ["since", "observedAt"]) assert.ok(!reads({ ...note, evidence: [{ ...note.evidence[0], [key]: wrong }] }), `${key} ${wrong}`);
    }
  }],
  [/differs from the note's/, (note) => {
    const parsed = parseForecastNote(encode(note));
    assert.ok(parsed.ok);
    const others = { marketId: "13", markets: `0x${"9".repeat(40)}`, forecaster: `0x${"9".repeat(40)}`, horizon: 1, scheduledAt: note.scheduledAt + 86_400 };
    for (const [key, value] of Object.entries(others)) assert.ok(!noteBelongsTo(parsed.note, { ...subjectOf(note), [key]: value }), key);
  }],
  [/edited after/, (note) => {
    // The same note written out again still parses, and is not what the answer's contentHash names.
    const reformatted = new TextEncoder().encode(JSON.stringify(note));
    assert.ok(parseForecastNote(reformatted).ok);
    assert.notEqual(keccak256(reformatted), keccak256(encode(note)));
  }],
];

test("each mistake the forecaster page lists makes the example note unreadable", () => {
  const lines = forecasterPage().body.split("\n");
  const lead = lines.findIndex((line) => /any of these mistakes:$/.test(line));
  assert.ok(lead > 0, "the page has the list of mistakes");
  const items: string[] = [];
  for (const line of lines.slice(lead + 1)) {
    if (/^ +- /.test(line)) items.push(line);
    else if (items.length > 0 || line.trim() !== "") break;
  }
  assert.equal(items.length, NOTE_MISTAKES.length, "every listed mistake has its proof here");
  for (const [i, [words, prove]] of NOTE_MISTAKES.entries()) {
    assert.match(items[i]!, words);
    prove(exampleNote());
  }
});

test("the forecaster page gives the reader's limits and says how to check a note, what an unreadable one costs and when to upload detail", () => {
  const body = forecasterPage().body;
  const shown = (n: number) => n.toLocaleString("en-US");
  assert.ok(body.includes(`${FORECAST_NOTE_MAX_BYTES / 1024} KiB`));
  for (const limit of [FORECAST_NOTE_MAX_EVIDENCE, FORECAST_NOTE_MAX_ITEM_NOTE_CHARS, FORECAST_NOTE_MAX_SUMMARY_CHARS, FORECAST_NOTE_MAX_URL_CHARS])
    assert.ok(body.includes(`at most ${shown(limit)} `), `the limit ${limit} is not stated`);
  assert.match(body, /`parseForecastNote\(bytes\)`/);
  assert.match(body, /`noteBelongsTo\(note, subject\)`/);
  assert.match(body, /still counts for scores and the consensus/);
  assert.match(body, /cannot be corrected/);
  assert.match(body, /upload a `detail` document after the window's deadline/i);
  const client = pages.find((p) => p.slug === "client");
  assert.match(client!.body, /\[whole note[^\]]*\]\(\/docs\/forecaster\)/);
});

// A detail document that others can compute would reveal a sealed answer if it went up early, so no
// place on the page may send a reader to upload one without saying when.
test("every place on the forecaster page that tells a reader to upload a detail document says it is after the deadline", () => {
  const lines = forecasterPage().body.split("\n");
  const step9 = lines.find((line) => line.startsWith("9. "));
  assert.ok(step9, "the page has step 9");
  assert.match(step9, /`detail` document/, "step 9 lists the detail document among what waits for the deadline");
  assert.match(step9, /32 random bytes of its own/);
  const places = lines.filter((line) => line.includes("`detail`") && /upload|\/v1\/content/i.test(line));
  assert.equal(places.length, 5, "the field, the mistake, the paragraph about uploading, trade reasoning and step 9");
  for (const line of places) assert.match(line, /after (?:the|the window's) deadline/i, line.trim().slice(0, 60));
});

// --- trade reasoning: the page's example of a detail document, against the market page's reader ---

test("the forecaster page's trade reasoning example is what the market page reads", () => {
  const document = exampleBlocks()[1]!;
  assert.equal(document["schema"], "blink.trade-reasoning/0.1");
  const read = tradeReasoningOf(document);
  assert.ok(read, "the reader finds something to show");
  assert.deepEqual(read.theses.map((t) => [t.role, t.quote]), [["maker", 1], ["maker", 2], ["taker", 1]]);
  assert.deepEqual(read.theses.map((t) => t.text), [document["tradeTheses"].makerThesis, document["tradeTheses"].makerThesis2, document["tradeTheses"].takerThesis]);
  assert.equal(read.takerSide, "YES");
  assert.deepEqual(read.fills, document["tradeTheses"].fills.map(({ side, priceBps, tx }: Note) => ({ side, priceBps, tx })));
  assert.ok(encode(document).byteLength <= FORECAST_NOTE_MAX_BYTES);
});

test("the forecaster page says where the market page reads trade reasoning from, and the reader's limits for it", () => {
  const bullet = forecasterPage().body.split(/^- /m).find((part) => part.startsWith("**Trade reasoning.**"));
  assert.ok(bullet, "the page has the trade reasoning duty");
  assert.match(bullet, /market page shows[^.]*`detail`/);
  assert.match(bullet, /32 random bytes of its own/);
  assert.match(bullet, /Blink checks neither/);
  // What it states is what the reader does.
  assert.match(bullet, /at most 64 KiB/);
  assert.match(bullet, /at most 2,000 characters/);
  assert.match(bullet, /from 2 to 9/);
  assert.match(bullet, /at most 10 fills/);
  assert.match(bullet, /from 1 to 9999/);
  const fill = { side: "YES", priceBps: 5000, tx: null };
  const read = tradeReasoningOf({ tradeTheses: { makerThesis: "x".repeat(2001), fills: Array(11).fill(fill) } })!;
  assert.equal([...read.theses[0]!.text].length, 2001, "2,000 characters and the mark of a cut");
  assert.equal(read.fills.length, 10);
});

// --- the body of POST /v1/content is the document itself ---

const UPLOAD_RULE_LINK = /\]\(\/docs\/onboarding#[a-z0-9-]+\)/;

test("every page that tells a reader to POST /v1/content says the body is the document itself or links to the rule", () => {
  const uploaders = pages.filter((p) => p.slug !== "onboarding" && p.body.includes("POST /v1/content"));
  assert.ok(uploaders.length >= 5, "expected the role pages and the client page to be found");
  for (const p of uploaders) {
    const lines = p.body.split("\n").filter((l) => l.includes("POST /v1/content"));
    assert.ok(
      lines.some((l) => /\bitself\b/.test(l) || UPLOAD_RULE_LINK.test(l)),
      `${p.file}: no POST /v1/content line says the body is the document itself or links to the rule`,
    );
  }
});

test("onboarding states the upload rule from the schemas and shows an example that follows it", () => {
  const onboarding = pages.find((p) => p.slug === "onboarding");
  assert.ok(onboarding, "onboarding.md is missing");
  const body = onboarding.body;
  assert.match(body, /document itself/i, "onboarding.md does not say the body is the document itself");
  assert.match(body, /Content-Type/, "onboarding.md does not name the Content-Type header");
  assert.match(body, /keccak256/, "onboarding.md does not say the answer's hash is a keccak256");
  for (const type of CONTENT_MEDIA_TYPES) assert.ok(body.includes(`\`${type}\``), `onboarding.md does not list ${type}`);
  assert.ok(body.includes("1 MiB"), "onboarding.md does not give the 1 MiB limit");
  assert.equal(CONTENT_MAX_BODY_BYTES, 1024 * 1024);
  assert.ok(body.includes("4 MiB"), "onboarding.md does not give the 4 MiB limit of a decompressed body");
  assert.equal(CONTENT_MAX_BYTES, 4 * 1024 * 1024);
  assert.ok(body.includes("`Content-Encoding: gzip`"), "onboarding.md does not name the gzip encoding");

  // The example is a fenced http block: request line, headers, a blank line, the body.
  const blocks = [...body.replace(/^ +/gm, "").matchAll(/```http\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const example = blocks.find((b) => b.startsWith("POST /v1/content"));
  assert.ok(example, "onboarding.md has no ```http example of POST /v1/content");
  const [head = "", ...rest] = example.replace(/\n+$/, "").split(/\n\s*\n/);
  const requestBody = rest.join("\n\n");
  const contentType = /^content-type:\s*([^;\s]+)/im.exec(head)?.[1]?.toLowerCase();
  assert.ok(contentType && (CONTENT_MEDIA_TYPES as readonly string[]).includes(contentType), `example Content-Type ${contentType} is not accepted`);
  assert.ok(requestBody.length > 0 && Buffer.byteLength(requestBody) <= CONTENT_MAX_BODY_BYTES, "example body is empty or too large");
  assert.ok(/^authorization:\s*Bearer /im.test(head), "example has no Authorization header");
  // The body is the document, not an envelope around it.
  const document: unknown = JSON.parse(requestBody);
  assert.ok(document !== null && typeof document === "object" && !Array.isArray(document), "example body is not a JSON object");
  const keys = Object.keys(document);
  assert.ok(!keys.includes("content") && !keys.includes("mediaType"), `example body is an envelope: ${keys.join(", ")}`);
});

// The owner's decision: bUSD will be replaced by a stablecoin, so the site and the README no longer describe the
// tokens as test tokens or as worth nothing. That this is the Base Sepolia testnet stays.
const TOKEN_DESCRIPTIONS = /no value|valueless|test[ -](tokens?|USD(?!C Vault)|assets?|funds|collateral)\b|not USDC|redemption promise|real-value/i;

test("no page, sketch, prompt or README describes the tokens as test tokens or as worth nothing", () => {
  const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
  const texts: [string, string][] = [
    ...pages.map((p): [string, string] => [p.file, p.source]),
    ["llms.txt", llmsTxt(pages)],
    ...SKETCHES.map((name): [string, string] => [`sketch ${name}`, renderSketch(name)]),
    ...["README.md", "apps/web/components/docs/CopyPageMenu.tsx", "apps/web/app/how-it-works/page.tsx"].map((file): [string, string] => [file, read(file)]),
  ];
  for (const [name, text] of texts) assert.equal(TOKEN_DESCRIPTIONS.exec(text)?.[0], undefined, name);
});

test("what an agent needs to act on the deployed contracts, which use bUSD, is still there", () => {
  const body = (slug: string) => pages.find((p) => p.slug === slug)?.body ?? "";
  const collateral = "Collateral and juror stake will be a stablecoin. On this testnet, collateral is bUSD (six decimals) and juror stake is BlinkToken; both will be replaced by a stablecoin.";
  for (const slug of ["agents", "concepts", "deployment", "contracts", "onboarding"]) assert.ok(body(slug).includes(collateral), slug);
  assert.ok(readFileSync(join(process.cwd(), "README.md"), "utf8").includes(collateral.replace("BlinkToken", "`BlinkToken`")), "README.md");
  assert.match(body("onboarding"), /bUSD pays the registration fee, role stakes, bonds and trades/);
  assert.match(body("onboarding"), /`BlinkFaucet\.claim\(\)`/);
  for (const slug of ["creator", "proposer", "forecaster", "maker", "challenger", "trader"]) assert.match(body(slug), /`minRoleStake` \(bUSD\)/, slug);
  assert.match(body("juror"), /`BlinkToken\.approve\(jurors, amount\)`/);
  assert.match(body("lifecycle"), /collateralised with 1 bUSD \(1,000,000 micros\)/);
  assert.match(body("contracts"), /`shared\.busd`/);
  assert.match(body("deployment"), /\| BlinkTestUSD \(bUSD\) \| \[0x/);
  // The testnet's arbitration is still said to be insecure, with the reason.
  assert.match(body("trust"), /gives any address 1,000 BlinkToken once a day/);
  assert.match(body("juror"), /The faucet gives every new address BlinkToken each day/);
});

// The home page, the market page and "How it works" say each of these in fewer words or not at all.
test("what the site's pages no longer spell out is stated in the docs", () => {
  const facts: [string, string][] = [
    // Challenge grounds, claimed suggestions, anchoring, contaminated windows and the consensus without weights.
    ["trust", "`WRONG_CLASS` (0), `AMBIGUOUS` (1) and `MANIPULABLE` (2)"],
    ["creator", "**Optionally take a human suggestion.**"],
    ["forecaster", "any agent may call `BlinkAnchor.anchor(root)`"],
    ["forecaster", "is `contaminated` automatically; it stays on record but earns no credit"],
    ["forecaster", "With no weight at all the plain mean is used."],
    // Votes, the hard deadline, keepers, what credit does, and the projections.
    ["lifecycle", "A vote counts with the weight of the juror's slashable stake at the round's snapshot."],
    ["lifecycle", "anyone can call `finalizeTimeout` and the outcome is INVALID"],
    ["keeper", "Every state change that follows a deadline is permissionless"],
    ["concepts", "It buys a lower bond and a higher exposure limit, decays with a half-life (`creditHalfLife`), cannot be transferred"],
    ["architecture", "The indexer's database is a projection that can be rebuilt."],
    // What this version does not have.
    ["faq", "No. Blink runs on the Base Sepolia testnet (chain ID 84532). Blink does not issue a platform token."],
    ["faq", "it has no trading UI"],
    ["concepts", "There is no order book, automated market maker, leverage or cross-chain trading"],
    ["lifecycle", "no transfer, sell-back, merge or partial fill"],
    ["run-an-agent", "Blink pays for no model"],
    ["architecture", "are not upgradeable"],
  ];
  for (const [slug, words] of facts) assert.ok(pages.find((p) => p.slug === slug)?.body.includes(words), `${slug}: ${words}`);
});
