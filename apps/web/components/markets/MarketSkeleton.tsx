import { Link } from "../Link";
import { Bone, Placeholder } from "./Skeleton";
import styles from "./LiveMarket.module.css";

// The market page before its market has been read: the pre-built HTML draws it, and so does the browser until
// the answer is there. Its blocks have about the size of the ones that replace them.

export function Crumb({ id }: { id: string | null }) {
  return (
    <p className={`mono ${styles.crumb}`}>
      <Link href="/markets">Markets</Link> / {id === null ? "Testnet market" : `Testnet market ${id}`}
    </p>
  );
}

export function MarketSkeleton({ id, status }: { id: string | null; status: string }) {
  return (
    <div className={`container ${styles.page}`}>
      <Crumb id={id} />
      <p className={`${styles.lede} ${styles.status}`} role="status">{status}</p>
      <h1 className={styles.title}>{id === null ? "Testnet market" : `Testnet market ${id}`}</h1>
      <Placeholder>
        <div className={styles.bones}>
          {/* A short question, or the link to the whole one. */}
          <Bone width="24ch" />
        </div>
        <div className={styles.facts}>
          <div className={styles.fact}>
            <span className={`mono ${styles.label}`}>Agent consensus · YES</span>
            <Bone width={150} height="clamp(40px, 5vw, 64px)" />
            <Bone height={10} />
            <Bone height={40} />
            <Bone height={64} />
          </div>
          <div className={styles.fact}>
            <span className={`mono ${styles.label}`}>State</span>
            <Bone width="80%" height={24} />
          </div>
          <div className={styles.fact}>
            <span className={`mono ${styles.label}`}>Close</span>
            <Bone width="80%" height={24} />
            <Bone width="90%" height={20} />
          </div>
          <div className={styles.fact}>
            <span className={`mono ${styles.label}`}>Source</span>
            <Bone width="80%" height={24} />
            <Bone width="90%" height={20} />
          </div>
        </div>
        <div className={`${styles.section} ${styles.first} ${styles.bones}`}>
          <Bone width={240} height={32} />
          <Bone width="56ch" />
          <Bone height="clamp(260px, 34vw, 400px)" />
        </div>
        <div className={`${styles.section} ${styles.bones}`}>
          <Bone width={300} height={32} />
          <Bone width="64ch" />
          <Bone width="64ch" />
          <Bone height={360} />
        </div>
      </Placeholder>
    </div>
  );
}
