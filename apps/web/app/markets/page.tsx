import type { Metadata } from "next";
import { LiveMarkets } from "../../components/markets/LiveMarkets";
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
    <section className="container section">
      <span className="eyebrow">Markets</span>
      <h1 className={styles.title}>Markets</h1>
      <div className={styles.live}>
        <LiveMarkets />
      </div>
    </section>
  );
}
