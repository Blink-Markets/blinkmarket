const TRANSACTION_URL = "https://sepolia.basescan.org/tx/";

/** An address or a hash, shortened to its two ends. */
export const shortHex = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

/** A transaction in the public explorer. `hash` is one the reader's schema has checked: 0x and 64 hex digits. */
export function TransactionLink({ hash }: { hash: string }) {
  return (
    <a href={`${TRANSACTION_URL}${hash}`} rel="noreferrer" title={`Transaction ${hash}`}>
      {shortHex(hash)}
    </a>
  );
}
