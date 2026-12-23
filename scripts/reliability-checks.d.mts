export interface Source {
  ref: string;
  note: string;
}
export interface Check {
  id: string;
  title: string;
  paths: RegExp[];
  added?: RegExp;
  check: string;
  sources: Source[];
}
export interface Change {
  path: string;
  added: string[];
}
export declare const checks: Check[];
export declare function matchingChecks(changes: Change[]): { check: Check; paths: string[]; line: string | undefined }[];
export declare function addedLines(diff: string): Map<string, string[]>;
