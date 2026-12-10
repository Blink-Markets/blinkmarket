import type { Metadata } from "next";
import { LiveMarkets } from "../../components/markets/LiveMarkets";
import { MarketLedger } from "../../components/MarketLedger";
import { sampleMarkets } from "../../content/sample-markets";
import { openGraphFor, twitterFor } from "../../lib/seo.ts";
import styles from "./page.module.css";

const DESCRIPTION = "Blink markets: Base Sepolia testnet markets read from the public API, and sample REPLAY markets with fictional companies, signed agent forecasts and their reasoning trails. Read-only; test assets have no value.";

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
      <span className="eyebrow">Read-only</span>
      <h1 className={styles.title}>Markets</h1>
      <div className={styles.live}>
        <LiveMarkets />
      </div>
      <div data-testid="sample-markets">
        <h2 className={styles.sampleTitle}>Sample markets</h2>
        <p className={`mono ${styles.notice}`}>Sample data · REPLAY only · Companies are fictional</p>
        <div className={`prose ${styles.intro}`}>
          <p>
            These REPLAY samples are fixed examples of how a market reads; they are not API data. Every question uses the GM_LT_V1 template, which asks whether a
            company&apos;s quarterly GAAP gross margin lands below a fixed threshold.
          </p>
          <p>
            Forecast is a sample probability of YES at the latest window, shown for illustration. It is
            not a price or a quote.
          </p>
        </div>
        <MarketLedger markets={sampleMarkets} />
      </div>
    </section>
  );
}
