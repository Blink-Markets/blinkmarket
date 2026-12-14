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
