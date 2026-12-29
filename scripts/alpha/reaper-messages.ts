import { basename, isAbsolute } from "node:path";

// What platform.ts tells reaper.ts, one JSON value per line, and how the reaper reads it. The reader
// is strict: the reaper drops what a plan names, so it accepts only the names platform.ts generates,
// and a line it does not understand changes nothing.

export interface ReaperPlan {
  adminUrl: string;
  database: string;
  roles: string[];
  specDirectory: string;
  /** The `application_name` of the session that runs the platform's CREATE statements. */
  controlApplication: string;
}
/** `controlBackend` is the server process of that session. */
export type ReaperMessage = ReaperPlan | { controlBackend: number } | { started: number } | { exited: number } | "done";

export interface ReaperState {
  plan?: ReaperPlan;
  controlBackend?: number;
  /** The service processes that are up. */
  services: Set<number>;
  done: boolean;
}

/** The platform's logins, one per process and one for the registration. */
const LOGINS = ["api", "indexer", "worker", "deploy"];

// Never 0, 1 or negative: `kill` reads those as this process group, init or a group.
const isPid = (value: unknown) => Number.isInteger(value) && (value as number) > 1;

type Unchecked = Partial<Record<keyof ReaperPlan, unknown>>;

/**
 * Whether the plan names what platform.ts generates, on a server that can be named. platform.ts asks
 * this before it creates anything: a plan the reaper would refuse is one it could not clean up after.
 */
export function isReaperPlan({ adminUrl, database, roles, specDirectory, controlApplication }: Unchecked): boolean {
  const suffix = typeof database === "string" ? /^blink_alpha_([0-9a-f]{16})$/.exec(database)?.[1] : undefined;
  return (
    suffix !== undefined &&
    // Without a server of its own, a client would connect to whatever the environment's defaults name.
    typeof adminUrl === "string" &&
    /^postgres(ql)?:\/\//.test(adminUrl) &&
    Array.isArray(roles) &&
    roles.length === LOGINS.length &&
    LOGINS.every((login) => roles.includes(`alpha_${login}_${suffix}`)) &&
    typeof specDirectory === "string" &&
    isAbsolute(specDirectory) &&
    basename(specDirectory) === "blink-alpha-specs-" + suffix &&
    controlApplication === "blink-alpha-control-" + suffix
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
  const { started, exited, controlBackend } = message as Record<"started" | "exited" | "controlBackend", unknown>;
  if (isPid(controlBackend) && state.controlBackend === undefined) state.controlBackend = controlBackend as number;
  else if (isPid(started)) state.services.add(started as number);
  else if (isPid(exited)) state.services.delete(exited as number);
  else if (!state.plan && isReaperPlan(message)) state.plan = message as ReaperPlan;
  else return false;
  return true;
}
