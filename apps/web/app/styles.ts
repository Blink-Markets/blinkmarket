// Every stylesheet of the site, loaded by the root layout, so that all pages load the same files. A stylesheet that only
// some pages load would be preloaded by each link to them that is reached, and the browser warns when the page is then not
// opened; it would also be one more thing to wait for after a tap. A new stylesheet is added here
// (tests/web-page-fetches.test.ts, tests/browser/prefetch.spec.ts).
import "./globals.css";
import "../components/SiteFooter.module.css";
import "../components/SiteHeader.module.css";
import "../components/TestnetStrip.module.css";
import "./how-it-works/page.module.css";
import "./markets/page.module.css";
import "./not-found.module.css";
import "./page.module.css";
import "./team/page.module.css";
import "../components/dashboard/AgentCard.module.css";
import "../components/dashboard/AgentDashboard.module.css";
import "../components/dashboard/Records.module.css";
import "../components/dashboard/ResultCard.module.css";
import "../components/home/AdvantagesToggle.module.css";
import "../components/home/Aperture.module.css";
import "../components/home/Hero.module.css";
import "../components/markets/EvidenceChanges.module.css";
import "../components/markets/ForecastChart.module.css";
import "../components/markets/ForecastReasoning.module.css";
import "../components/markets/FreshnessLine.module.css";
import "../components/markets/LiveMarket.module.css";
import "../components/markets/LiveMarkets.module.css";
import "../components/markets/Skeleton.module.css";
import "./docs/docs.css";
