export interface Area {
  id: string;
  name: string;
  paths: RegExp[];
  commands: string[];
  ciJob: string;
  /** False for the rows CI does not run on every pull request (images, autonomous). */
  perPush: boolean;
  note: string;
}
export interface PlanStep {
  command: string;
  areas: string[];
  ciJob: string;
  note: string;
}
export const areas: Area[];
export function readDocsOnlyPattern(ciYaml: string): RegExp;
export function planFor(
  paths: string[],
  docsOnly: RegExp,
): { skipCheck: boolean; steps: PlanStep[] };
export function changedPaths(base?: string, cwd?: string): string[];
