import { ReaderError, getAccount, getDeployment, getForecaster, listEveryMarket, listFills, listPositions } from "../../lib/api/reader.ts";
import { toAgentView } from "../../lib/api/to-agent.ts";
import type { AgentView } from "../../content/agent-view.ts";

/**
 * Everything the dashboard shows of one address, read at once but for the trades; null for an address that never
 * registered. It brings zod and the schemas, so the component loads it with import() once there is an address to read.
 */
export async function readAgent(address: string): Promise<AgentView | null> {
  const readAt = Math.floor(Date.now() / 1000);
  const held = listPositions(address);
  const [account, deployment, positions, fills, markets, forecaster] = await Promise.allSettled([
    getAccount(address),
    getDeployment(),
    held,
    // Only once every page of the positions is answered: the index can move on between two answers, and a redeemed
    // position no longer says which trades belong to it. A list of fills older than the positions would then give a
    // wrong result. tests/web-agent-dashboard.test.ts holds this order.
    held.then(() => listFills(address)),
    listEveryMarket(),
    getForecaster(address),
  ]);
  if (account.status === "rejected") {
    if (account.reason instanceof ReaderError && account.reason.kind === "NOT_FOUND") return null;
    throw account.reason;
  }
  // A part that is missing would read as "none", so nothing is shown unless all of it was read.
  for (const part of [deployment, positions, fills, markets, forecaster]) if (part.status === "rejected") throw part.reason;
  const done = <T,>(part: PromiseSettledResult<T>) => (part as PromiseFulfilledResult<T>).value;
  return toAgentView({ ...done(deployment), account: account.value, positions: done(positions), fills: done(fills), markets: done(markets), forecaster: done(forecaster) }, readAt);
}
