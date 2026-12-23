export interface Source {
  ref: string;
  note: string;
}
export interface Check {
  id: string;
  title: string;
  paths: RegExp[];
  /** When set, a triggering file must also add or remove a line that matches. */
  lines?: RegExp;
  check: string;
  sources: Source[];
}
export interface Change {
  path: string;
  lines: string[];
}
export declare const checks: Check[];
export declare function matchingChecks(changes: Change[]): { check: Check; paths: string[]; line: string | undefined }[];
export declare function changedLines(diff: string): Map<string, string[]>;
