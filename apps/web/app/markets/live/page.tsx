import type { Metadata } from "next";
import { Suspense } from "react";
import { LiveMarket } from "../../../components/markets/LiveMarket";
import { MarketSkeleton } from "../../../components/markets/MarketSkeleton";
import { API_BASE } from "../../../lib/api/config.ts";

// A testnet market is read from the public API in the visitor's browser, by id (/markets/live/?id=7):
// market ids appear after the site is built, so the static export cannot pre-build them. The pre-built
// HTML has no market content, so the page is not indexed and is left out of the sitemap.
export const metadata: Metadata = {
  title: "Testnet market",
  description: "A Base Sepolia testnet market read from the public API: its question, forecast windows and the source changes that forecasters reported.",
  robots: { index: false },
};

export default function LiveMarketPage() {
  return (
    <>
      {/* The page reads the API as soon as its script runs, so the connection is opened with the HTML. In the markup, not
          with preconnect() of react-dom: that would also open it on every page that prefetches this one. */}
      <link rel="preconnect" href={API_BASE} crossOrigin="anonymous" />
      {/* data-reading: the market starts after the header, which must not take the time until then for idle (lib/when-idle.ts). */}
      <Suspense
        fallback={
          <div data-reading="">
            <MarketSkeleton id={null} status="Reading the market from the public API. This page needs JavaScript to show it." />
          </div>
        }
      >
        <LiveMarket />
      </Suspense>
    </>
  );
}
