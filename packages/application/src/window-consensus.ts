import { consensus, forecasterWeight } from "@blink/domain";
import type { ForecastStore, ForecastWindow } from "@blink/ports";

/**
 * The credit-weighted consensus of one closed window and the number of answers it counts. Credit is
 * taken as the platform knew it at the deadline, so a later score never moves the consensus. Shared
 * by the consensus route and the freshness route, so the two cannot disagree.
 */
export async function windowConsensus(
  store: Pick<ForecastStore, "answers" | "creditStats">,
  window: Pick<ForecastWindow, "id" | "deadline">,
): Promise<{ probabilityBps: number | null; submissions: number }> {
  const answers = await store.answers(window.id);
  // Without answers there is no consensus and no weight to look up.
  if (answers.length === 0) return { probabilityBps: null, submissions: 0 };
  const stats = await store.creditStats(
    answers.map((a) => a.forecaster),
    window.deadline,
  );
  const weights = Object.fromEntries(
    stats.map((s) => [s.address, forecasterWeight(s)]),
  );
  return {
    probabilityBps: consensus(answers, weights),
    submissions: answers.length,
  };
}
