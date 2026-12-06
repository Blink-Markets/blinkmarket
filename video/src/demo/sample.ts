import { parseRun } from "./run.ts";
import sampleJson from "./sample-run.json";

/** The committed sample run: invented data, drawn when no run file is present. */
export const sampleRun = parseRun(sampleJson);
