import { z } from "zod";
import { Hash, Uint256 } from "./core.ts";

/**
 * The largest market spec, in bytes. GET /v1/markets returns up to 100 specs in one page and the
 * website refuses a body over 1 MiB, so a page of the largest specs must fit in that.
 */
export const MARKET_SPEC_MAX_BYTES = 8192;

/** The reason of a refused spec can repeat its text (the schema names an unknown key), so it is cut to this. */
const REASON_MAX_CHARS = 500;

const text = (max: number) => z.string().min(1).max(max);

export const MarketSpecV02 = z
  .strictObject({
    schema: z.literal("blink.market-spec/0.2"),
    title: text(200),
    question: text(2000),
    class: z.enum(["A", "B", "C"]),
    resolution: z.strictObject({
      yes: text(2000),
      no: text(2000),
      invalid: z.string().max(2000).optional(),
    }),
    sources: z.array(z.url({ protocol: /^https$/ })).max(10),
    computation: z
      .strictObject({
        templateId: Hash,
        parserHash: Hash,
        extraction: z.string().max(2000),
      })
      .optional(),
    suggestionId: z.uuid().optional(),
    reference: z
      .strictObject({
        block: Uint256.optional(),
        time: z.number().int().positive().optional(),
      })
      .superRefine((reference, ctx) => {
        if (reference.block === undefined && reference.time === undefined)
          ctx.addIssue({ code: "custom", path: [], message: "at least one of block or time" });
      })
      .optional(),
  })
  .superRefine((spec, ctx) => {
    if (spec.class === "A" && !spec.computation)
      ctx.addIssue({
        code: "custom",
        path: ["computation"],
        message: "Class A requires computation",
      });
  });
export type MarketSpecV02 = z.infer<typeof MarketSpecV02>;

export type ParsedMarketSpec =
  | { ok: true; spec: MarketSpecV02; bytes: Uint8Array }
  | { ok: false; reason: string };

/** Why a document of this size is not read as a spec. Its size alone says so, without its bytes. */
export const specTooLarge = (size: number) =>
  `SPEC_TOO_LARGE: ${size} bytes, at most ${MARKET_SPEC_MAX_BYTES}`;

/**
 * Parses frozen spec bytes. The spec hash is keccak256 of exactly these bytes, so the result hands
 * the input back untouched and nothing here ever serializes the spec again.
 */
export function parseMarketSpec(bytes: Uint8Array): ParsedMarketSpec {
  if (bytes.length > MARKET_SPEC_MAX_BYTES)
    return {
      ok: false,
      reason: specTooLarge(bytes.length),
    };
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return { ok: false, reason: "BOM" };
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "INVALID_UTF8" };
  }
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return { ok: false, reason: "INVALID_JSON" };
  }
  const parsed = MarketSpecV02.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return {
      ok: false,
      reason: `INVALID_SPEC: ${issue.path.join(".") || "(root)"}: ${issue.message}`.slice(
        0,
        REASON_MAX_CHARS,
      ),
    };
  }
  return { ok: true, spec: parsed.data, bytes };
}
