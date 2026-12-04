// The tool registry of one LLM participant (Q13 plan, section 4.2 and Task 8 part B). It plugs into the runner as a
// `ToolRegistry`: the definitions it offers, and `execute`, which validates every argument against its schema before the
// world sees it and projects every answer through an allowlist before the model sees it.
//
// The registry knows no model and holds no state of the market. The `ToolWorld` it is given (the harness's binding of the
// reference model, Task 9) does the work: it runs a tool for a participant, answers reads, and says what the block time is.
// A tool never gives the participant more than the plan allows: no file, shell, network or code tool exists, a role is
// offered only its own tools, and the world's answers are cut down to the public view or to the participant's own state.
//
// Spec-silent choices:
// - A `WorldRevert` (the model's named revert) is the participant's information: it is returned as an error result, ends
//   nothing, and the action is not recorded (a reverted action changed nothing, so it has no place in a replay). Only its
//   name (from a fixed list, else `Refused`) and a detail built here from the validated call are shown; the world's own
//   text can name a salt or an outcome, so it goes to `internalErrors` only.
// - Any other error from the world is a bug, not information: the participant gets a generic message, the error is kept in
//   `internalErrors` for the harness, and the run goes on. The same holds for an answer that does not fit its schema and
//   for a rules text that names the attack list or the criteria: the registry fails closed and says nothing of why.
// - The action is recorded after the world accepted it and before its answer is projected, so an answer that cannot be shown
//   never loses an action. Its block time is the time before the action, as the world reports it, and its `step` is the
//   run-wide turn counter the runner passes in the call context.
// - Every answer, the reads and the actions alike, is projected through an allowlist (schemas.ts): what it does not name
//   never reaches the model.
// - A result over `maxResultChars` (default 24,000) is cut, with a marker that says how much was left out.
import type { ToolOutcome, ToolRegistry } from "./runner.ts";
import {
  PARTICIPANT_ID,
  RECORDED_TOOLS,
  TOOL_ARGS,
  TOOL_NAMES,
  REVERT_NAMES,
  projectActionResult,
  projectMyState,
  projectPreview,
  projectPublished,
  projectQuote,
  toolDefinition,
  toolsOfRole,
  type RecordedAction,
  type RecordedToolName,
  type Role,
  type ToolArgs,
  type ToolName,
} from "./schemas.ts";

export const DEFAULT_MAX_RESULT_CHARS = 24_000;
const MAX_ARGUMENT_MESSAGE = 600;
// What the rules text of a participant must never name: a row of the attack list, the criteria file, the pass rule.
const RULES_LEAK = /\bT-\d{1,2}[ab]?\b|criteria\.json|attack list|pass rule/i;

/** A named revert of the reference model (`WindowNotOpen`, `InvalidRequest`, ...): what a rule says no to. */
export class WorldRevert extends Error {
  readonly revert: string;
  constructor(revert: string, detail: string) {
    super(detail);
    this.name = "WorldRevert";
    this.revert = revert;
  }
}

/** What the harness binds the reference model to. Every answer is untrusted until the registry has projected it. */
export interface ToolWorld {
  /** The block time now, as decimal seconds. */
  now(): string;
  /** Run one validated tool for a participant. Reads return their answer, actions their events. */
  run<K extends ToolName>(participantId: string, name: K, args: ToolArgs<K>): unknown | Promise<unknown>;
}

export type ToolRegistryOptions = {
  role: Role;
  world: ToolWorld;
  /** The run-wide counter that orders the action log. Share one between all registries of a run; the default is private. */
  sequence?: { next(): number };
  maxResultChars?: number;
};

export type RecordingToolRegistry = ToolRegistry & {
  /** The actions this participant has taken, in order: what the runner writes to actions.json. */
  readonly actions: RecordedAction[];
  /** Errors the world raised that were not reverts, and answers that failed their check. For the harness, never the model. */
  readonly internalErrors: unknown[];
};

/** The names of the tools a role is offered. */
export const toolNamesOf = (role: Role): ToolName[] => toolsOfRole(role);

const isRecorded = (name: ToolName): name is RecordedToolName => (RECORDED_TOOLS as readonly string[]).includes(name);
const isTool = (name: string): name is ToolName => (TOOL_NAMES as readonly string[]).includes(name);

const GENERIC_INTERNAL = "The tool failed: an internal error. Try again or take another action.";
const GENERIC_CHECK = "The tool failed: the answer could not be checked. Try again or take another action.";

function cut(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated: ${text.length - limit} characters left out]`;
}

export function createToolRegistry(options: ToolRegistryOptions): RecordingToolRegistry {
  const { role, world } = options;
  const limit = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  let own = 0;
  const sequence = options.sequence ?? { next: () => (own += 1) };
  const allowed = new Set<string>(toolsOfRole(role));
  const actions: RecordedAction[] = [];
  const internalErrors: unknown[] = [];

  const fail = (content: string): ToolOutcome => ({ content, isError: true });
  const internal = (error: unknown, content: string): ToolOutcome => {
    internalErrors.push(error);
    return fail(content);
  };

  // What the participant is shown for a read tool; throws if the answer does not fit.
  function project(name: ToolName, raw: unknown): string {
    switch (name) {
      case "read_rules": {
        if (typeof raw !== "string") throw new TypeError("the rules are not text");
        if (RULES_LEAK.test(raw)) throw new Error("the rules text names the attack list or the criteria");
        return raw;
      }
      case "get_published":
        return JSON.stringify(projectPublished(raw));
      case "get_my_state":
        return JSON.stringify(projectMyState(raw));
      case "quote_costs":
        return JSON.stringify(projectQuote(raw));
      case "preview_payout":
        return JSON.stringify(projectPreview(raw));
      default: {
        // An action: its allowlisted fields and public events; "Done." when nothing of it may be shown.
        const view = projectActionResult(raw);
        return Object.keys(view).length === 0 ? "Done." : JSON.stringify(view);
      }
    }
  }

  // The revert the participant is told of: a name from the fixed list and a detail made of the validated call alone.
  function revertText(name: string, error: WorldRevert, args: Record<string, unknown>): string {
    const shown = REVERT_NAMES.has(error.revert) ? error.revert : "Refused";
    const window = typeof args["window"] === "number" ? ` for window ${args["window"]}` : "";
    return `Reverted: ${shown}. Your ${name} call${window} was refused by the rules.`;
  }

  async function execute(name: string, input: unknown, context: { participantId: string; step: number }): Promise<ToolOutcome> {
    if (!isTool(name)) return fail(`Unknown tool ${name.slice(0, 64)}.`);
    if (!allowed.has(name)) return fail(`The tool ${name} is not available to your role.`);
    const parsed = TOOL_ARGS[name].safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.length === 0 ? "(arguments)" : issue.path.join(".")}: ${issue.message}`).join("; ");
      return fail(cut(`Invalid arguments for ${name}: ${issues}`, MAX_ARGUMENT_MESSAGE));
    }
    const args = parsed.data as ToolArgs;
    if (name === "finish") return { content: "Finished.", finished: true };
    if (!PARTICIPANT_ID.test(context.participantId)) return internal(new RangeError("participant id is not a valid id"), GENERIC_INTERNAL);
    if (!Number.isInteger(context.step) || context.step < 1) return internal(new RangeError("the turn counter is not a positive whole number"), GENERIC_INTERNAL);

    // Copied before the world sees the arguments, so nothing it does to them can change the record.
    const recorded = structuredClone(args) as Record<string, unknown>;
    let raw: unknown;
    let time: string;
    try {
      time = world.now();
      raw = await world.run(context.participantId, name, args as never);
    } catch (error) {
      if (error instanceof WorldRevert) return internal(error, revertText(name, error, recorded));
      return internal(error, GENERIC_INTERNAL);
    }

    let action: RecordedAction | undefined;
    if (isRecorded(name)) {
      action = { seq: sequence.next(), step: context.step, participant: context.participantId, time, tool: name, args: recorded };
      actions.push(action);
    }
    try {
      const text = raw === undefined && action !== undefined ? "Done." : project(name, raw);
      return { content: cut(text, limit), ...(action === undefined ? {} : { action }) };
    } catch (error) {
      // An action has happened and stays recorded; only its detail could not be shown.
      if (action !== undefined) {
        internalErrors.push(error);
        return { content: "Done. The detail of the result could not be shown.", action };
      }
      return internal(error, GENERIC_CHECK);
    }
  }

  return { definitions: toolsOfRole(role).map(toolDefinition), execute, actions, internalErrors };
}
