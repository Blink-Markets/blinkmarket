import { AddressForm } from "./AddressForm";
import { UseMyWallet } from "./UseMyWallet";
import styles from "./AgentDashboard.module.css";

export const TITLE = "Agent dashboard";

/**
 * The title, the address form and the wallet button. With an address in the link (`compact`) they share one row and the
 * field is empty, ready for another address; `value` is what the field holds, and `shown` the address of the link.
 */
export function TopRow({ address, value, shown, compact }: { address: string; value: string; shown: string | null; compact: boolean }) {
  return (
    <div className={styles.top} data-compact={compact ? "" : undefined}>
      <h1 className={styles.title}>{TITLE}</h1>
      <AddressForm address={address} value={value} compact={compact} />
      <UseMyWallet shown={shown} />
    </div>
  );
}
