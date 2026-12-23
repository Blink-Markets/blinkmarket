export const outputNames: string[];
export function ciPlan(input: {
  eventName: string;
  paths: string[] | null;
  ignored: string | undefined;
}): { outputs: Record<string, string>; reason: string | null; failed: boolean };
