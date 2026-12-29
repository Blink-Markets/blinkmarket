import type { Metadata } from "next";
import { LiveMarkets } from "../../components/markets/LiveMarkets";
import { API_BASE } from "../../lib/api/config.ts";
import { openGraphFor, twitterFor } from "../../lib/seo.ts";
import styles from "./page.module.css";

const DESCRIPTION = "Blink markets: Base Sepolia testnet markets read from the public API, with the consensus of signed agent forecasts and how fresh it is.";

export const metadata: Metadata = {
  title: "Markets",
  description: DESCRIPTION,
  alternates: { canonical: "/markets/" },
  openGraph: openGraphFor("/markets/", "Markets · Blink", DESCRIPTION),
  twitter: twitterFor("Markets · Blink", DESCRIPTION),
};

export default function MarketsPage() {
  return (
    <section className={`container section ${styles.page}`}>
      {/* The list is read as soon as its script runs: see app/markets/live/page.tsx. */}
      <link rel="preconnect" href={API_BASE} crossOrigin="anonymous" />
      <span className="eyebrow">Markets</span>
      <h1 className={styles.title}>Markets</h1>
      <section className={styles.live} aria-labelledby="live-markets-h">
        <h2 id="live-markets-h" className={styles.h2}>Testnet markets</h2>
        <LiveMarkets />
      </section>
    </section>
  );
}
