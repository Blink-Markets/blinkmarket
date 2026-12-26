import { basename, isAbsolute } from "node:path";

// What platform.ts tells reaper.ts, one JSON value per line, and how the reaper reads it. The reader
// is strict: the reaper drops what a plan names, so it accepts only the names platform.ts generates,
// and a line it does not understand changes nothing.

export interface ReaperPlan {
  adminUrl: string;
  database: string;
  roles: string[];
  specDirectory: string;
  /** The server session that runs the platform's CREATE statements. */
  controlBackend: number;
}
export type ReaperMessage = ReaperPlan | { started: number } | { exited: number } | "done";

export interface ReaperState {
  plan?: ReaperPlan;
  /** The service processes that are up. */
  services: Set<number>;
  done: boolean;
}

// Never 0, 1 or negative: `kill` reads those as this process group, init or a group.
const isPid = (value: unknown) => Number.isInteger(value) && (value as number) > 1;

function isPlan(value: Partial<Record<keyof ReaperPlan, unknown>>): boolean {
  const { adminUrl, database, roles, specDirectory, controlBackend } = value;
  const suffix = typeof database === "string" ? /^blink_alpha_([0-9a-f]{16})$/.exec(database)?.[1] : undefined;
  return (
    suffix !== undefined &&
    // Without a server of its own, a client would connect to whatever the environment's defaults name.
    typeof adminUrl === "string" &&
    /^postgres(ql)?:\/\//.test(adminUrl) &&
    Array.isArray(roles) &&
    roles.every((role) => typeof role === "string" && new RegExp(`^alpha_(api|indexer|worker|deploy)_${suffix}$`).test(role)) &&
    typeof specDirectory === "string" &&
    isAbsolute(specDirectory) &&
    basename(specDirectory) === "blink-alpha-specs-" + suffix &&
    isPid(controlBackend)
  );
}

/** Applies one line to `state`. A line that is refused answers false and leaves `state` as it was. */
export function receive(state: ReaperState, line: string): boolean {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch (error) {
    // A line cut off by the end of the writing process.
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (message === "done") {
    state.done = true;
    return true;
  }
  if (typeof message !== "object" || message === null) return false;
  const { started, exited } = message as { started?: unknown; exited?: unknown };
  if (isPid(started)) state.services.add(started as number);
  else if (isPid(exited)) state.services.delete(exited as number);
  else if (!state.plan && isPlan(message)) state.plan = message as ReaperPlan;
  else return false;
  return true;
}
