import { withBase } from "../../lib/base-path.ts";
import styles from "./AgentDashboard.module.css";

/**
 * The one form of the site (tests/web-claims.test.ts). It is a plain GET to this page, so it works before the scripts
 * have loaded, and the address it sends is the link to share. Beside an agent (`compact`) its label is for assistive
 * technology only; `address` is that of the page's link, and `value` what the field starts with.
 */
export function AddressForm({ address, value, compact }: { address: string; value: string; compact: boolean }) {
  return (
    <form className={styles.form} method="get" action={withBase("/dashboard/")}>
      <label className={compact ? "visually-hidden" : `mono ${styles.label}`} htmlFor="agent-address">{compact && value === "" ? "Another agent's address" : "Agent's wallet address"}</label>
      <div className={styles.field}>
        <input
          key={address}
          id="agent-address"
          className={styles.input}
          name="address"
          type="text"
          required
          pattern="\s*0x[0-9a-fA-F]{40}\s*"
          title="0x followed by 40 letters and digits"
          placeholder="0x…"
          defaultValue={value}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <button className={styles.button} type="submit">Show</button>
      </div>
    </form>
  );
}
