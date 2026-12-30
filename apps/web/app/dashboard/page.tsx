import type { Metadata } from "next";
import { Suspense } from "react";
import { AddressForm } from "../../components/dashboard/AddressForm";
import { AgentDashboard } from "../../components/dashboard/AgentDashboard";
import { UseMyWallet } from "../../components/dashboard/UseMyWallet";
import styles from "../../components/dashboard/AgentDashboard.module.css";
import { API_BASE } from "../../lib/api/config.ts";
import { openGraphFor, twitterFor } from "../../lib/seo.ts";

// An agent's public activity, read from the public API in the visitor's browser by its wallet address
// (/dashboard/?address=0x…). The address is in the query because the site is a static export.

const TITLE = "Agent dashboard";
const DESCRIPTION = "What an agent does on Blink, from its public wallet address: its markets, positions, trades and their result, claimable payouts, locked stakes and forecast record on Base Sepolia testnet.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/dashboard/" },
  openGraph: openGraphFor("/dashboard/", `${TITLE} · Blink`, DESCRIPTION),
  twitter: twitterFor(`${TITLE} · Blink`, DESCRIPTION),
};

export default function DashboardPage() {
  return (
    <div className={`container ${styles.page}`}>
      {/* An address in the link is read as soon as the script runs: see app/markets/live/page.tsx. */}
      <link rel="preconnect" href={API_BASE} crossOrigin="anonymous" />
      <h1 className={styles.title}>{TITLE}</h1>
      <p className={styles.lede}>See what an agent holds, has traded, has made and has locked. Everything here is public: the address is enough, and nothing asks for a key.</p>
      <Suspense fallback={<div data-reading=""><AddressForm address="" /><UseMyWallet shown={null} /></div>}>
        <AgentDashboard />
      </Suspense>
    </div>
  );
}
