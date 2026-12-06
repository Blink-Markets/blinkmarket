// Turns a run's step into the words and figures the live scene draws, from the templates in `script.ts`.
import { busdLabel, elapsedLabel, percentLabel, priceLabel, type DemoRun, type EventKind, type RunEvent } from "./run.ts";
import { demoScript } from "./script.ts";

export type StepText = { actor: string; action: string; figure?: string; more?: string; gap: string; market?: string; tx?: string };

/** Replaces each {name} with its value. */
export const fill = (template: string, vars: Record<string, string | number | undefined>): string =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key] ?? ""));

const needs = (template: string): string[] => [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);

export function describeStep(run: DemoRun, index: number): StepText {
  const event: RunEvent = run.events[index]!;
  const previous = index > 0 ? run.events[index - 1]!.t : 0;
  const text = demoScript.live.steps[event.kind] as { action: string; figure?: string; more?: string };
  const vars: Record<string, string | undefined> = {
    pairs: event.pairs,
    side: event.side,
    price: event.priceBps === undefined ? undefined : priceLabel(event.priceBps),
    quantity: event.quantity,
    probability: event.probabilityBps === undefined ? undefined : percentLabel(event.probabilityBps),
    outcome: event.outcome,
    phase: event.phase === undefined ? undefined : demoScript.live.phase[event.phase],
    how: event.how === undefined ? undefined : demoScript.live.how[event.how],
    amount: event.payoutMicros === undefined ? undefined : busdLabel(event.payoutMicros),
  };
  const out: StepText = {
    actor: event.agent === "" ? demoScript.live.clock : event.agent,
    action: text.action,
    gap: fill(demoScript.live.gap, { time: elapsedLabel(event.t - previous) }),
  };
  if (text.figure !== undefined && needs(text.figure).every((key) => vars[key] !== undefined)) out.figure = fill(text.figure, vars);
  if (text.more !== undefined && (event.repeats ?? 0) > 0) out.more = fill(text.more, { n: event.repeats });
  if (event.market !== undefined) out.market = fill(demoScript.live.market, { id: event.market });
  if (event.tx !== undefined) out.tx = fill(demoScript.live.tx, { hash: event.tx });
  return out;
}

/** The rail phase each step belongs to (an index into `demoScript.live.phases`). */
const PHASE_OF: Record<EventKind, number> = { created: 0, opened: 1, quote: 2, fill: 2, forecast: 2, closed: 3, proposal: 4, challenge: 4, vote: 4, round: 4, appeal: 4, final: 5, redeemed: 6 };

/** The furthest rail phase reached once `index` steps have played (`events.length` or more is the end); -1 before the first. */
export function reachedPhase(run: DemoRun, index: number): number {
  if (index < 0) return -1;
  return Math.max(...run.events.slice(0, index + 1).map((e) => PHASE_OF[e.kind]));
}

/** The words around the live run. A payout is claimed only when the run has a redemption step. */
export function liveCopy(run: DemoRun): { intro: string; outro: string; phases: string[] } {
  const paid = run.events.some((e) => e.kind === "redeemed");
  const key = paid ? "paid" : "whole";
  const markets = new Set(run.events.flatMap((e) => (e.market === undefined ? [] : [e.market]))).size;
  const { intro, outro, phases } = demoScript.live;
  return {
    intro: markets > 1 ? fill(intro.many[key], { n: markets }) : intro.one[key],
    outro: outro[key],
    phases: paid ? [...phases] : phases.slice(0, -1),
  };
}
