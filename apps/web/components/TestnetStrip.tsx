import styles from "./TestnetStrip.module.css";

export function TestnetStrip() {
  return (
    <div role="note" className={`mono ${styles.strip}`}>
      Currently on Base Sepolia
    </div>
  );
}
