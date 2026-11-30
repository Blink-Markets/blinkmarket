import styles from "./TestnetStrip.module.css";

export function TestnetStrip() {
  return (
    <div role="note" className={`mono ${styles.strip}`}>
      Base Sepolia testnet · Test assets have no value · No trading on this site
    </div>
  );
}
