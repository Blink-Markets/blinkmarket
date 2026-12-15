import { MarketSpecV02 } from "@blink/schemas";

/** The chain head one `getBlock` of the latest block returns. */
export type ChainHead = { block: bigint; timestamp: bigint };

/**
 * True when a set `block` or `time` is at or before the head. A reference has to be later than the
 * current block, and that head is already mined before `createMarket` can land, so equality is past.
 * An absent reference is not past.
 */
export function referenceIsPast(
  reference: { block?: string | undefined; time?: number | undefined } | undefined,
  head: ChainHead,
): boolean {
  if (reference === undefined) return false;
  if (reference.block !== undefined && BigInt(reference.block) <= head.block) return true;
  if (reference.time !== undefined && BigInt(reference.time) <= head.timestamp) return true;
  return false;
}

/** A reference as the market spec allows it: a `block`, a `time`, or both, and nothing else. */
export type MarketReference = NonNullable<MarketSpecV02["reference"]>;

/**
 * Reads the `reference` of a stored spec with the market spec's own schema, so a value the spec would
 * refuse (a block that is not a decimal below 2^256, a time that is not a positive integer, no field
 * at all, an unknown key) is reported and never reaches a comparison. An absent reference is fine.
 */
export function parseMarketReference(
  value: unknown,
): { ok: true; reference: MarketReference | undefined } | { ok: false } {
  const parsed = MarketSpecV02.shape.reference.safeParse(value);
  return parsed.success ? { ok: true, reference: parsed.data } : { ok: false };
}
