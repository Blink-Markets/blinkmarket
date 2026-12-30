import { markDots } from "../../content/agent-mark.ts";
import styles from "./AgentCard.module.css";
import type { CSSProperties } from "react";

/** The mark of an address (content/agent-mark.ts). Decoration: assistive technology skips it. */
export function AgentMark({ address, enter }: { address: string; enter: boolean }) {
  return (
    <svg className={styles.mark} viewBox="0 0 76 76" aria-hidden="true" data-testid="agent-mark" data-enter={enter ? "" : undefined}>
      {markDots(address).map((dot, i) => (
        <circle key={i} cx={dot.x} cy={dot.y} r={dot.r} className={dot.warm ? styles.warm : styles.cool} style={{ "--i": i } as CSSProperties} />
      ))}
    </svg>
  );
}
