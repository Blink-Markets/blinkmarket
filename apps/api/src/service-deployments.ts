import { resolutionRulesOf } from "@blink/adapters";
import { collateralOf, participantRolesOf, type ProtocolDeployment } from "@blink/schemas";

/** What the RFQ relay and the forecast service need from the deployment served, its role names included. */
export function serviceDeployments(deployment: ProtocolDeployment) {
  const { generation, params, shared } = deployment;
  const rules = resolutionRulesOf(deployment);
  const roles = participantRolesOf(rules);
  return {
    rfq: {
      markets: generation.markets,
      rules,
      maxFillShares: params.maxFillShares,
      unit: collateralOf(deployment).unit,
      tradeRole: roles.trade,
      feeBps: params.feeBps,
      makerFeeShareBps: params.makerFeeShareBps,
    },
    forecast: {
      markets: generation.markets,
      anchor: shared.anchor,
      forecastRole: roles.forecast,
    },
  };
}
