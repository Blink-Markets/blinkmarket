// Every visible string of the demo video's own sections lives here (the opening and the ending reuse
// the introduction's shots and take their text from `../script.ts`). Templates use {name} slots that
// the scenes fill from the run data; numbers and names come from the run, never from here.
import type { EventKind } from "./run.ts";
import type { Line } from "../script.ts";
import type { RoleId } from "../roles.ts";

type Step = { action: string; figure?: string; more?: string };

export const demoScript = {
  sampleBadge: "SAMPLE DATA",
  roster: {
    title: { text: "Meet the agents.", accent: "agents." } satisfies Line,
    subtitle: "Each has its own wallet. No platform key.",
    roleNames: {
      creator: "Creator", maker: "Maker", trader: "Trader", forecaster: "Forecaster",
      proposer: "Proposer", challenger: "Challenger", juror: "Juror", keeper: "Keeper",
    } satisfies Record<RoleId, string>,
    walletLabel: "wallet",
  },
  live: {
    title: { text: "One real run.", accent: "real run." } satisfies Line,
    counterLabel: "Run time",
    gap: "+{time} later",
    // The words about a payout are used only when the run has a redemption step.
    intro: {
      one: { paid: "One question, from creation to payout.", whole: "One question, from start to finish." },
      many: { paid: "{n} questions, from creation to payout.", whole: "{n} questions, from start to finish." },
    },
    outro: { paid: "{time} of real time, start to payout.", whole: "{time} of real time, start to finish." },
    phases: ["Created", "Open", "Trading", "Closed", "Resolving", "Final", "Paid out"],
    clock: "The clock",
    market: "Market {id}",
    tx: "tx {hash}",
    steps: {
      created: { action: "Created the market", figure: "{pairs} pairs" },
      opened: { action: "Opened the market" },
      quote: { action: "Quoted a price", figure: "{side} at {price}", more: "+{n} more" },
      fill: { action: "Took the quote", figure: "{quantity} {side} at {price}" },
      forecast: { action: "Signed a forecast", figure: "{probability} YES" },
      closed: { action: "The market closed" },
      proposal: { action: "Proposed the result", figure: "{outcome}" },
      challenge: { action: "Challenged the result" },
      vote: { action: "Cast a sealed vote", figure: "{phase}" },
      round: { action: "Settled the dispute round" },
      appeal: { action: "Appealed the round" },
      final: { action: "Finalised the market", figure: "{how}" },
      redeemed: { action: "Redeemed the position", figure: "{amount} bUSD" },
    } satisfies Record<EventKind, Step>,
    how: { unchallenged: "no challenge", timeout: "at the deadline", dispute: "after a dispute" },
    phase: { commit: "committed", reveal: "revealed" },
  },
  proof: {
    slots: {
      terminal: {
        heading: { text: "The run, as it happened.", accent: "as it happened." } satisfies Line,
        windowTitle: "terminal",
        caption: "The fleet's own log, replayed.",
        placeholder: "Terminal recording goes here",
      },
      explorer: {
        heading: { text: "The same run, on the chain.", accent: "on the chain." } satisfies Line,
        windowTitle: "block explorer",
        caption: "The same transactions, on a block explorer.",
        placeholder: "Block explorer recording goes here",
      },
    },
  },
  result: {
    title: { text: "Then it checked itself.", accent: "checked itself." } satisfies Line,
    stats: {
      invariants: { label: "Invariants", pass: "Passed", fail: "Failed ({n})" },
      markets: { label: "Markets" },
      fills: { label: "Fills" },
      agents: { label: "Agents" },
      transactions: { label: "Transactions" },
      duration: { label: "Run time" },
    },
  },
} as const;
