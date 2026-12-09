import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { LiveMarket } from "../../../components/markets/LiveMarket";
import styles from "./page.module.css";

// A testnet market is read from the public API in the visitor's browser, by id (/markets/live/?id=7):
// market ids appear after the site is built, so the static export cannot pre-build them. The pre-built
// HTML has no market content, so the page is not indexed and is left out of the sitemap.
export const metadata: Metadata = {
  title: "Testnet market",
  description: "A Base Sepolia testnet market read from the public API: its question, forecast windows and the source changes that forecasters reported.",
  robots: { index: false },
};

function Shell() {
  return (
    <div className={`container ${styles.page}`}>
      <p className={`mono ${styles.crumb}`}><Link href="/markets">Markets</Link> / Testnet market</p>
      <h1 className={styles.title}>Testnet market</h1>
      <p className={styles.lede}>Reading the market from the public API. This page needs JavaScript to show it.</p>
    </div>
  );
}

export default function LiveMarketPage() {
  return (
    <Suspense fallback={<Shell />}>
      <LiveMarket />
    </Suspense>
  );
}
