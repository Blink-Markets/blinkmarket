export interface Graph {
  nodes: Map<
    string,
    {
      edges: Set<string>;
      spawns: Set<string>;
      literals: Set<string>;
      normalized: Set<string> | null;
      prefixes: Set<string> | null;
    }
  >;
  exists: Set<string>;
  workspace: Record<string, string>;
}
export interface SelectedTest {
  file: string;
  reasons: string[];
}
export interface CheckPlan {
  /** A reason when the whole `pnpm check` must run instead of a selection, else null. */
  full: string | null;
  typecheck: { root: boolean; web: boolean; video: boolean };
  contracts: boolean;
  tests: SelectedTest[];
  docsOnly: boolean;
}
export const unitTest: RegExp;
export const conventionsTest: string;
export const alwaysRunTests: { file: string; reason: string; when?: RegExp }[];
export const fullSuiteTriggers: { pattern: RegExp; reason: string }[];
export function createGraph(input: {
  sources: Record<string, string>;
  others?: string[];
  workspace?: Record<string, string>;
  packageScripts?: Record<string, string>;
}): Graph;
export function reachable(graph: Graph, seeds: string[]): Map<string, string | null>;
export function unitTestFiles(graph: Graph): string[];
export function planCheck(paths: string[], graph: Graph, docsOnlyPattern: RegExp): CheckPlan;
export function needsArtifacts(plan: CheckPlan, graph: Graph): boolean;
export function executionOrder(
  plan: CheckPlan,
  graph: Graph,
): { contractsFirst: boolean; typechecks: string[] };
export function testConcurrency(cpus: number): number;
export function loadRepo(root?: string): Graph;
