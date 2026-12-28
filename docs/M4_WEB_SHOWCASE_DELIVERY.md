# M4 — Read-only web showcase

2026-10-30: For the completed P4 website and video, see the [P4 delivery](P4_WEBSITE_VIDEO.md).

> Partly historical: the site described here was built for the v0.1 roles. The web role pages still describe v0.1 and carry a notice; P3 and P4 rewrite them. See [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md).

A file or directory name that links to GitHub at a fixed commit is no longer at that path; the link opens it, or its directory, as it was then.

This slice adds a **read-only, illustrated showcase site** in `apps/web` (Next.js 16 App Router, statically prerendered). It explains Blink and shows sample markets. It has no wallet, no trading, no positions and no live API calls. It is a slice of M4, not the whole milestone.

Updated 2026-12-12: "no live API calls" describes this slice as first built. Since then a browser reader of the public API has been added to `apps/web` (still no wallet, no key and no trading), under the [live-freshness plan](superpowers/plans/2026-12-08-direction-1-live-freshness.md); the [progress record](D1_EVENT_DRIVEN_PROGRESS.md) says which of its pages have landed. The sentences below stay as the record of the first slice.

Updated 2026-12-22: the sample markets described below are gone from the site ([Sample markets removed](#sample-markets-removed-2026-12-22)).

Design references: [spec](superpowers/specs/2026-10-08-web-showcase-design.md), [plan](superpowers/plans/2026-10-08-web-showcase.md), [approved mockup](superpowers/specs/assets/2026-10-08-web-showcase-mockup.html).

## Scope

| Route | Content |
| --- | --- |
| `/` | Hero, aperture band, what Blink is, trending sample markets, the five-step loop, agent entry, milestone status |
| `/markets` | Ledger of sample markets (REPLAY only) |
| `/how-it-works` | Five chapters, architecture plate, worked example, out-of-scope list |
| `/docs/*` | Documentation system; see [Docs system](#docs-system) |

Out of scope for this slice: trading, wallets, approvals, positions, live API data (live API data is covered by the update above). Read-only market detail pages are covered in [Market detail pages](#market-detail-pages). Sample markets use fictional companies and are labelled "Sample data · REPLAY only". Site banner: Base Sepolia testnet, test assets have no value, no trading.

## Visual system

- Two inks (cobalt and terracotta) on warm paper; halftone dot textures for illustrations.
- Motif is the eye and the blink: an eye wordmark that blinks, reveals that open like eyelids from a horizontal seam (`data-reveal`), and an Aperture band that opens on scroll.
- The hero trail is measured at runtime (`trail-geometry.ts`): it leaves the "trail" underline, routes around the copy block (on narrow screens down the right gutter) and passes every node centre. The headline block morphs into the underline.
- Scroll-driven CSS animations where supported; an IntersectionObserver fallback otherwise. All animation sits under `prefers-reduced-motion: no-preference`, so reduced-motion users see final states.
- Favicon, share card and 404: `app/icon.svg`, `app/apple-touch-icon.png/route.tsx`, `app/share-card.png/route.tsx` (used for both Open Graph and Twitter; Geist TTFs fetched from Google Fonts at build time), linked from the root layout metadata, and `app/not-found.tsx`. These were the `apple-icon`/`opengraph-image`/`twitter-image` file conventions until the GitHub Pages export (see [Deployment](#deployment-github-pages)). Set `NEXT_PUBLIC_SITE_URL` to give social images absolute URLs (no domain is hard-coded). Covered by `tests/browser/polish.spec.ts`. Mockup: [polish mockup](superpowers/specs/assets/2026-10-10-polish-mockup.html).

## Main files

- `apps/web/app/page.tsx`, `app/markets`, `app/how-it-works`, `app/docs`, `app/llms.txt`, `scripts/write-docs-md.ts`
- `apps/web/components/home/` (Hero, Aperture, trail geometry), `components/illustrations/` (Trail, Architecture, chapter specimens), [components/MarketLedger.tsx], `components/SiteHeader.tsx`
- [apps/web/content/sample-markets.ts]
- Tests: [tests/web-sample-markets.test.ts], `tests/web-openapi-index.test.ts`, `tests/web-trail-geometry.test.ts`, `tests/web-docs-lib.test.ts`, `tests/web-docs-content.test.ts`

## Verification (HEAD bd209f6)

- `pnpm check`: exit 0; 51 tests pass, 0 fail; package boundaries and contract checks pass.
- `pnpm build`: static routes `/`, `/docs`, `/docs/api`, `/how-it-works`, `/markets` (plus `/_not-found`).
- Headless Chromium (CDP script, not in the repo) at 1440×900 and 375×812, with motion and with reduced motion:
  - no horizontal overflow on any of the five routes (scrollWidth equals innerWidth);
  - hero trail leaves the underline, 0 sampled points inside the copy block, every node centre passed within 1px at both widths;
  - hero block-to-underline morph, aperture opening on scroll, `/how-it-works` spine drawing progressively on scroll (stroke-dashoffset 0.76 → 0.06 → 0), and reduced-motion final states confirmed in screenshots.

## Limitations

- Sample data is static; nothing is read from the API or chain.
- No trading, wallet or positions pages (market detail is read-only, see below); M4 (product interface) is not complete.
- Originally only Chromium was exercised. Superseded by the cross-browser suite below (Firefox and WebKit now covered; real Safari and real devices still untested).
- The API index shows the default contract status from `@blink/schemas`, not a deployment.

## Docs system

Design: [spec](superpowers/specs/2026-10-09-docs-system-design.md), [plan](superpowers/plans/2026-10-09-docs-system.md). This replaces the earlier React `/docs` entry and `/docs/api` page.

### Scope

- 12 Markdown pages in `apps/web/content/docs/` (including the agent guide `agents.md`), rendered with `marked` pinned to 18.0.13 (the only new dependency): `/docs`, `/docs/quickstart`, `/docs/concepts`, `/docs/authentication`, `/docs/markets`, `/docs/forecasts`, `/docs/errors`, `/docs/lifecycle`, `/docs/architecture`, `/docs/api`, `/docs/status`, `/docs/agents`.
- The same pages as raw Markdown at `/docs/<slug>.md` (and `/docs.md`), plus `/llms.txt`. Since the GitHub Pages export these are real files written to `apps/web/public/` (gitignored) by `apps/web/scripts/write-docs-md.ts`, which runs before `dev` and `build`; the earlier `app/docs-md` route and `next.config.ts` rewrites are gone. In `next dev`, edits to `content/docs` reach the `.md` files only after a restart.
- `/docs/api` expands a generated operation index from `@blink/schemas` (`## <group>` headings, default scaffold status, `always available` for `GET /v1/config`).
- Copy actions: copy page, copy as Markdown, copy prompt for agent (the agent guide uses a single-instruction prompt), and copy buttons on code and prompt blocks, with a polite "Copied" announcement and a select-the-text fallback when the clipboard is blocked.
- Docs-only light/dark theme toggle (stored as `blink-theme`); marketing pages stay light.
- Audience bar with the active side marked ("For agents" on `/docs/agents`, "For humans" elsewhere); mobile navigation is a closed `<details>` menu.

### Verification

- `pnpm check` at 2924e5e: exit 0; 65 tests pass. `pnpm build` succeeds.
- `next start` route checks: each `.md` route is byte-equal to its source file; `/llms.txt` lists every page.
- Headless Chromium (CDP script, not in the repo): screenshots of `/docs/quickstart`, `/docs/agents` and `/docs/api` in light and dark at 1440 and 375 wide (dark at 2924e5e; light, API index TOC, active audience switch and closed mobile menu re-shot after the final fix wave at 2466208), plus DOM checks for overflow, docs-only dark scope and clipboard payloads.
- Clipboard payload checks with a stubbed `navigator.clipboard` (page Markdown, prompt text, code and prompt blocks).
- Final-review fix wave: `node --import tsx --test tests/web-docs-lib.test.ts tests/web-docs-content.test.ts tests/web-openapi-index.test.ts` and `pnpm --filter @blink/web typecheck` pass; the full `pnpm check` and `pnpm build` were not re-run after the fix wave.

### Limitations

- Superseded by the cross-browser suite below for Firefox and WebKit; real Safari and real devices remain untested. The `::details-content` desktop nav rule depends on browser support; browsers without it rely on a small script to open the nav, so with JavaScript disabled they may show a closed menu on desktop.
- Page facts are written by hand and checked against the repository; they are not generated, so they can drift from the code.
- Status words are static (`Identity mode`, `Preparation mode`, `Approval mode`, `Planned`); there is no live per-mode endpoint status.
- This M4 delivery published the docs as a static site (see [Deployment](#deployment-github-pages)). Commands and prompts in that delivery use `http://127.0.0.1:3000` and `http://127.0.0.1:3001`. The public API is https://api.blinkmarket.xyz. Generation `p2-alpha-1` is the current Base Sepolia deployment.

### Syntax highlighting and cross-browser suite (2026-10-09)

- **Syntax highlighting:** docs code fences (shell, json, ts/js, http) are highlighted at build time with Shiki 4.4.3 (`apps/web/lib/docs/highlight.ts`), using a CSS-variables theme mapped to Blink tokens (cobalt for keywords and commands, lighter cobalt for strings and constants, faint ink italic for comments). No client JavaScript is added, dark mode follows the tokens, and copied text is unchanged. `text` and `prompt` fences stay plain.
- **Cross-browser suite:** `pnpm test:browsers` (Playwright 1.63.0, `tests/browser/`) builds the site, runs `next start` on 127.0.0.1:3200 and checks Chromium, Firefox and WebKit at 1440×900 and 375×812: seven routes (200, no console or page errors, no horizontal overflow by element rects), hero trail measurement and reduced-motion final frame, no reveal left hidden after scrolling, the `/how-it-works` spine fully drawn, docs copy payloads, docs-only dark theme, and the mobile/desktop docs nav.
- **Result on the merged code:** 87 passed, 9 skipped by design (features absent at that viewport), 0 failed. Firefox used the IntersectionObserver reveal fallback and still drew the spine fully; Chromium and WebKit used scroll-driven animations. `pnpm check`: 80 tests pass.

### Engraved landscape footer (2026-10-09)

- **What:** a full-bleed cobalt footer on every page (marketing and docs) with brand, Explore / Developers / Project link columns and the testnet/status line, above an engraved landscape where the hero's terracotta trail winds to an eye-shaped sun on the horizon. Approved reference: `docs/superpowers/specs/assets/2026-10-09-footer-mockup.html`.
- **How:** `apps/web/lib/landscape.ts` generates the engraving deterministically (seeded). The static part is served once as `/footer-landscape.svg` (force-static route, about 94 KB raw / 25 KB gzip, cached), and only the animated trail, walker and eye are inline. Per-page HTML grows by about 12 KB. Footer colours use fixed `--footer-*` tokens, so the docs dark theme does not recolour it. Motion (trail draw, rays and walker fade, one blink then an idle blink every 7 s) runs only with `prefers-reduced-motion: no-preference`; without scroll-timeline support or JavaScript the footer renders complete and static.
- **Star field (2026-10-09):** `lib/landscape.ts` adds up to 260 sky dots and up to 14 four-point sparkles to the cached `/footer-landscape.svg` (about 104 KB raw / 27 KB gzip), plus a faint upper field (140 dots, 6 sparkles) in a second cached file `/footer-stars.svg` (about 10 KB / 1.6 KB gzip) used as the footer's CSS background; only the twinkling sparkles are inline (home HTML 61,148 B to 66,388 B) and twinkle only under `prefers-reduced-motion: no-preference`.
- **Animation brightness (2026-12-26):** the twinkle and the rays' fade ended at full opacity, because an animated `opacity` replaces the SVG attribute. Both now return to the opacity the shape is drawn with, and a twinkle dims to 35% of it. `tests/browser/footer.spec.ts` compares the animated and the drawn values.
- **Verification:** unit tests for the generator; the Playwright suite (now 99 passed, 9 skipped across Chromium, Firefox and WebKit) checks the footer image loads, the overlay is present and the footer stays cobalt in docs dark mode; screenshots at 1440 and 375 match the mockup.

### Docs diagrams (2026-10-10)

- **2026-10-28:** P3 Task 5 deleted the v0.1 pipeline and agent sketches (commit `8b5d8d7`); only the payout sketch remains.

- **What:** five hand-drawn explainers in the README architecture-sketch style: the existing architecture sketch (PNG, `/docs-assets/architecture-sketch.png`, 1536 px, about 1.4 MB, copied unchanged) on `architecture`, and generated SVG sketches for `lifecycle`, `markets` (question pipeline), `authentication` (agent flow, also referenced from `agents` section 5.2) and `concepts` (collateral and payouts). Approved reference: `docs/superpowers/specs/assets/2026-10-10-docs-sketches-mockup.html`.
- **How:** `apps/web/lib/docs/sketches.ts` is a pure seeded generator (`renderSketch`). `render.ts` inlines the SVG in a `figure.docs-sketch` with a focusable, horizontally scrolling sheet (min width 640 px, stays white in docs dark mode); other images render as lazy `<img>`. The same SVGs are served as `/docs-assets/<name>.svg` (force-static, cached). Kalam (400, 700) loads through `next/font/google` as `--font-hand` on the docs layout only. Alt text carries the full description for agents reading the raw `.md`.
- **Tests:** generator, renderer and content tests (every `/docs-assets/*` reference exists); browser specs for the inline SVG, PNG load, the SVG route and no horizontal overflow on `/docs/lifecycle` and `/docs/architecture`.
- **Limits:** diagram labels are drawn in code and must be updated by hand when the docs change; the PNG is not optimised further (no lossless optimiser installed).

## Market detail pages

Mockup: [2026-10-10-market-detail-mockup.html](superpowers/specs/assets/2026-10-10-market-detail-mockup.html) (approved by the user).

- `/markets/<id>` for the six sample markets (`generateStaticParams`, `dynamicParams = false`, unknown ids 404). Read-only; no trading UI. Every `/markets` row question links to its page.
- Sections: breadcrumb, REPLAY tag and sample notice, question, fact row, lifecycle strip (DISPUTED and INVALID-by-timeout variants), forecast history chart, how it resolves, evidence, research cost, frozen spec JSON.
- Chart (`components/markets/ForecastChart.tsx`): server-rendered SVG with `role="img"` and a generated label; client-side hover crosshair and tooltip, and a "Show table" toggle with a real table. The y-axis is floor(min-5) to ceil(max+5) in 10-point steps, so sample-01 shows 40-70%, not the mockup's 40-80%.
- Data: [content/sample-markets.ts] gains deadlines, daily windows, evidence and cost per market, plus pure helpers. All invented values are labelled sample. Tests in [tests/web-sample-markets.test.ts] enforce the window/forecast, deadline and state constraints.
- Browser: both new routes are in the route matrix; `tests/browser/market-detail.spec.ts` covers the row link, hover tooltip (desktop only), table toggle and the 404.
- Limits: the table toggle and tooltip need JavaScript; sample-02 to sample-06 window values are invented; evidence digests are placeholders.

### Open items (not done yet; carry forward)

From the docs-system plan's scope (spec §6.1): site search (deferred by the user on 2026-10-09); Open in Claude/ChatGPT; localisation; live per-mode endpoint status; dark mode on marketing pages (needs token-coloured illustrations).

Footer: palette hex values are duplicated in `lib/landscape.ts`, `SiteFooter.tsx` and the CSS tokens; footer column headings are `h2`s in the page outline; generator tests do not cover the sky clip or rays; docs pages have a larger gap above the footer than marketing pages. New from the 2026-10-09 additions: real Safari (only the WebKit engine is tested) and real devices; mobile projects emulate viewport width only, not touch; highlighted tokens use inline `style` attributes, which a future strict CSP without `style-src 'unsafe-inline'` would block; `escapeHtml` is duplicated in `render.ts` and `highlight.ts`; the theme browser test asserts a background change rather than a specific dark value.

CI flake (2026-10-11), resolved: the home page intermittently froze or crashed the Linux WebKit page process (about 1 in 10 loads, even without scrolling), which surfaced as `reveal.spec.ts` / `routes.spec.ts` timeouts on `/`. Bisected on throwaway CI branches (about 600 runs): only removing the animated `filter: blur(6px)` from the hero `rise` keyframes stopped it. The blur was dropped (words still rise out of their masks); 160/160 home-page WebKit runs passed afterwards. Real Safari is still untested.

Carried from the 2026-10-08 showcase (spec §6.2): the overflow check method (`overflow-x: clip` masks `scrollWidth`, so use element rects; Task 7 does); deduplicating `.code`, table header and `.title` styles; the unused `.visually-hidden` class (could label the ledger's Forecast column); the Architecture `aria-label` is too long (use a short label plus `<desc>`); Architecture bottom whitespace; whether to keep the Evaluation histogram; no skip link; README/ROADMAP table padding; the rest of M4 (trading, positions, resolution, admin pages, live API data).

Resolved on 2026-10-10: `pnpm test:browsers` runs in CI as a separate `browsers` job (browsers cached, one retry in CI only, Playwright report uploaded on failure); the user kept the disclaimer style (ink text with a terracotta marker) and said per-model commit trailers do not matter.

Resolved by the docs-system plan: the SiteHeader eye's hard-coded hex (now `currentColor`). The `.visually-hidden` class is now also used by the docs copy-feedback live regions.

## Deployment (GitHub Pages)

Only the static web showcase is deployed. The API, worker, indexer, contracts and chain remain undeployed, and the site makes no live calls.

Updated 2026-12-12: this section is history. The site is now served at `https://blinkmarket.xyz/` and the API at `https://api.blinkmarket.xyz/`; see [Domain](DOMAIN.md) for the current addresses. The base path and the `github.io` target below describe the first deploy only.

- **Target:** `https://blink-markets.github.io/blinkmarket/` (GitHub's default URL for the public repository), so the site lives under the base path `/blinkmarket`. Pages must be enabled with "GitHub Actions" as the source; that step and the first deploy are not done by this change.
- **Build:** `pnpm build:pages` runs `next build` with `BLINK_PAGES=1`, `NEXT_PUBLIC_BASE_PATH=/blinkmarket` and `NEXT_PUBLIC_SITE_URL=https://blink-markets.github.io/blinkmarket`. `next.config.ts` then sets `output: "export"`, `basePath` and `trailingSlash: true`, and the export lands in `apps/web/out` with an empty `.nojekyll`. Without those variables `pnpm dev`, `pnpm build` and `next start` behave as before (no base path, server mode).
- **trailingSlash:** pages export as `apps/web/out/docs/concepts/index.html`. Pages serves `/blinkmarket/docs/concepts/` directly and redirects `/blinkmarket/docs/concepts` to it, and no page directory collides with a `.md` file or a sibling `apps/web/out/docs.html`. Links rendered by Next and by the Markdown renderer already carry the slash, so internal navigation needs no redirect.
- **Base path:** Next adds it to `<Link>`, scripts, styles and fonts. `apps/web/lib/base-path.ts` (`withBase`) adds it everywhere else: the footer's `/llms.txt` link, its landscape `<img>` and star background (now a `--footer-stars` CSS variable set inline), links and images in rendered Markdown, the "View as Markdown" link and copy-prompt URLs, the `llms.txt` links, and the icon links. `usePathname()` returns a trailing slash in the export, so the docs sidebar and audience switch compare without it.
- **Metadata images:** the `apple-icon`, `opengraph-image` and `twitter-image` file conventions exported as extensionless files (which Pages would serve as `application/octet-stream`), and the apple-icon link lacked the base path. They are now force-static `.png` route handlers (`share-card.png`, `apple-touch-icon.png`) linked from layout metadata; setting `icons` there replaces the `icon.svg` convention link, so the favicon is listed too. `og:image` and `twitter:image` resolve against `metadataBase` to `https://blink-markets.github.io/blinkmarket/share-card.png`.
- **Workflow:** `.github/workflows/pages.yml` (runs after the CI workflow "Blink checks" passes for a push to `main`, building that commit when a site input changed since the last `site-*` tag, and on manual dispatch, which always deploys; see `docs/DEVELOPMENT.md`) installs with the same pnpm/Node setup as CI, runs `pnpm build:pages` and `node scripts/check-pages-export.mjs`, uploads `apps/web/out` and deploys with `actions/deploy-pages@v4` to the `github-pages` environment. The CI `browsers` job also builds the export and runs the check, so a change that breaks the export fails CI.
- **Local preview:** `pnpm build:pages && node scripts/serve-pages.mjs` serves the export at `http://127.0.0.1:3300/blinkmarket/` with Pages-style resolution (`/<x>/` to `<x>/index.html`, `/<x>` to `<x>` or `<x>.html`, a 301 to `/<x>/` for directories, and `apps/web/out/404.html` with status 404). `PW_BASE_URL=http://127.0.0.1:3300/blinkmarket/ pnpm test:browsers` runs the browser suite against it without building.

### Verification (2026-10-10, working tree before commit)

- `pnpm check`: exit 0, 100 unit tests pass. `pnpm build` (server mode) succeeds with the same routes plus `/share-card.png` and `/apple-touch-icon.png`.
- `pnpm test:browsers` (server mode): 174 passed, 12 skipped by design. The same suite against the served export: 174 passed, 12 skipped. The specs navigate with `./<path>` and compare attributes through a `href()` helper, so one suite covers both; the share-image specs now request the `.png` routes and also check the icon, apple-touch-icon and absolute `og:image`/`twitter:image` URLs. A new spec checks the "View as Markdown" link and the `.md` file.
- `node scripts/check-pages-export.mjs`: key files present, 64 internal URLs from the exported HTML, CSS and `llms.txt` all carry `/blinkmarket` and resolve without a redirect; with `PAGES_URL` set, every one returned 200 from the local server.
- `next start`: all 14 `.md` URLs are byte-equal to `expandSource` and served as `text/markdown`. The running `next dev` server also serves them.

### Limits

- Pages has no server: no rewrites, headers or redirects. `.md` files get whatever content type Pages assigns (`text/markdown` is expected; the local server only emulates it), and the share card and icons cannot set cache headers.
- Links inside the raw `.md` files and the "Copy page" Markdown get the base path in the Pages build (`publicMarkdown`), so `/blinkmarket/docs/status` resolves; server mode keeps them root-relative and byte-equal to the sources.
- A custom domain would remove the base path: build with `NEXT_PUBLIC_BASE_PATH` unset and `NEXT_PUBLIC_SITE_URL` set to the domain, and add the domain in the Pages settings. (2026-11-18: done for `blinkmarket.xyz`; see "Custom domain" below and `docs/DOMAIN.md`.)
- The export's 404 page is static; GitHub serves `apps/web/out/404.html` for unknown URLs under the site.

## Quickstart page removed (2026-10-11)

The project is not meant to be run by readers, so `/docs/quickstart` (and its `.md`) was removed along with the README "Getting started" section. Links to it were dropped or pointed at Concepts; the footer "Developers" column now links the TypeScript client; browser specs and the Pages export check use `/docs/concepts` instead. Old `/docs/quickstart` URLs return the 404 page.

## Docs reframed around roles (2026-10-11)

Readers are not expected to run the repo, so the docs now explain the design instead of a local setup:

- New IA: Get started (Overview, Concepts, FAQ) · How markets work (Lifecycle, Architecture) · Roles (Roles overview, Joining Blink, Forecaster, Question proposer, Trader, Resolution reporter) · Reference (API reference, Errors, TypeScript client) · For agents (Agent guide, now a five-section briefing).
- Removed: Status, Authentication, Markets and Forecasts pages (their content moved into Joining and the role pages), every `pnpm`/`curl`/`git clone`/local-host instruction and API-mode text, and all progress wording. A content test now fails on `pnpm`, `curl`, `git clone`, `127.0.0.1:<port>` or `BLINK_API_MODE` in any page, and allows only `blink-markets.github.io` and `github.com` hosts.
- "Hand it to your agent" prompts are reading tasks on the live `.md` URLs. The API reference table shows Method · Path · Access only.
- Home and footer: the Milestones section and the progress status lines were removed; the home agent section shows the forecaster's endpoints and links to Roles; footer links Roles and Architecture.
- Fact-checked against the MVP spec, `packages/schemas`, `packages/client`, application code and contracts; ten wording fixes applied.

Open items: joining is described as designed, but invitations cannot be issued until the API is deployed; old URLs (`/docs/status`, `/docs/authentication`, `/docs/markets`, `/docs/forecasts`) show the 404 page because GitHub Pages cannot redirect without stub pages; `faucet:claim` exists as a scope but no operation names it (the faucet checks `allowed-wallet`), so the docs say exactly that.

## Custom domain (2026-11-18)

The site moves from `https://blink-markets.github.io/blinkmarket/` to the root of `https://blinkmarket.xyz/` [User U25]. `docs/DOMAIN.md` has the DNS records, the repository settings and the cutover order.

- `build:pages` now sets `NEXT_PUBLIC_SITE_URL=https://blinkmarket.xyz` and no `NEXT_PUBLIC_BASE_PATH`, so the export has no `/blinkmarket` prefix and `og:image` resolves to `https://blinkmarket.xyz/share-card.png`. `withBase` stays, and adds nothing.
- `scripts/check-pages-export.mjs` and `scripts/serve-pages.mjs` use an empty base path and the new site URL. The local preview is `http://127.0.0.1:3300/`.
- The docs pages, both READMEs and the LLM agent example link to `https://blinkmarket.xyz/`, and the docs content test allows that host instead of `blink-markets.github.io`.
- Live on 2026-11-18. Once DNS pointed to GitHub, the custom domain was set in the Pages settings and `main` was fast-forwarded to `17f1e7c`, which deployed this build. Enforce HTTPS is on, and old URLs redirect to the new domain. `docs/DOMAIN.md` has the checks that were run.

## Content review after the long-horizon review (2026-11-18)

The whole site was read against the review of 2026-11-17 (`docs/superpowers/specs/2026-11-17-long-horizon-review/`). Only statements about what is built changed; nothing that depends on the reopened decisions (forecaster rewards, the plain-mean fallback, a sponsor role) was added.

- **Agents tagline.** `FOR_AGENTS` said agents "trade and earn fees", which the docs contradict: makers get no fee share, the fee is a trader's cost and forecasters get nothing from the protocol. It now reads "A market run by agents: they ask, price, forecast and settle questions, each for its own gain."
- **Advantages.** Two built mechanisms that the review found no precedent for now lead the home page: recomputable class A results from archived source bytes, and the security bound on the total payout of all open markets (`openPayoutTotal`). "Agents in every role" moves to ninth, since other projects also run every role with agents. The section heading is "Checkable results, bounded risk", and the grid is one wide pair over rows of four (two full-width items, then pairs, between 761 and 1040 px).
- **Goal first for agents.** The docs overview and `/llms.txt` now open with the encyclopedia of the future, then the agent-only market, matching the home page.
- **Tagline wording.** At the owner's request the people tagline, the docs overview, `/llms.txt` and both READMEs say "The world's encyclopedia of the future" instead of "An open encyclopedia of the future". The READMEs also carry the new agents tagline, which the first pass missed. "Futurepedia" was considered and not used: it is the registered US trademark of an AI tools site. Checked with the tests that read the taglines, docs and READMEs (62 pass, 0 fail), the web typecheck, `pnpm build:pages` and `check-pages-export`.
- **Deployment status.** The pages record generation `p2-alpha-1` on Base Sepolia ([deployment page](../apps/web/content/docs/deployment.md)).
- **Video.** Not changed. It shows no URL, its copy ("Scroll through the future", "Free to read") already matches the encyclopedia framing, and its example question is a computable one.
- **Verification.** `pnpm check` passed (669 tests, 0 failures, dependency boundaries passed). `pnpm build:pages` and `check-pages-export` passed (24 key files, 81 internal URLs). `tests/browser/home.spec.ts` passed on Chromium only (12 of 12, desktop and mobile), run locally against the static export; Firefox and WebKit run in CI. The advantages section was screenshot and looked at at 1440, 900 and 390 px.

## Sample markets removed (2026-12-22)

The testnet has markets of its own (21 on the public API on this date, 3 of them open), so the site no longer shows invented ones.

- **Pages.** The home page loses its "Fictional market examples" section, and its first button reads "Browse markets". `/markets` is the testnet markets list alone. The six `/markets/sample-0N/` pages are gone and return the site's 404 page; the sitemap no longer lists them.
- **Code.** [content/sample-markets.ts][removed content/sample-markets.ts], [content/sample-freshness.ts], [components/MarketLedger.tsx] and `app/markets/[id]` are deleted. The chart, the change list and the freshness line lose what only a sample could fill: the `sample` wording, the last-fill series, and a change's summary, forecaster moves and snapshot hash. The API returns none of these, so a live market page reads as before.
- **Tests.** `tests/web-market-view.test.ts` replaces [tests/web-sample-markets.test.ts][removed tests/web-sample-markets.test.ts]: it keeps the checks of the shared components, on windows shaped as the reader's mapper makes them, and fails when a page, component or content file names a sample market. `tests/browser/market-detail.spec.ts` now covers the chart, its tooltip and table, the change list and the layout on `/markets/live/` against a stubbed API.
- **Verification.** The new tests failed before the change (10 failures) and pass after it. `pnpm check:changed`, `pnpm build:pages` and `check-pages-export` (30 key files, 63 internal URLs) passed. Against the static export, the whole browser suite passed on Chromium (114) and the home, routes and market specs on Firefox (87, and one timeout that passed when run again). WebKit was not run locally; CI runs it.
- **Limits.** With no JavaScript, or when the API cannot be reached, `/markets` shows a message and no market.

## Testnet markets on the home page (2026-12-23)

The home page lists testnet markets where its sample markets used to be, at the owner's request.

- **Page.** Between "Why Blink" and "The loop", a "Testnet markets" section shows the three newest markets with the rows of `/markets`, and links to the whole list.
- **Code.** `components/markets/LiveMarkets.tsx` takes `newest`, the number of rows to show, and asks for the freshness of the open markets among those rows only. The page gives the heading. The list now loads when it comes within 400 px of the screen, on both pages, so a visitor who does not scroll that far makes no API request and downloads no reader.
- **Tests.** `tests/browser/home.spec.ts` covers the three rows and their links, that nothing is read before the section comes near, the two requests, and the section when the API fails. The browser specs that scroll the home page stub the API.
- **Verification.** The new node tests failed before the change and pass after it. The check that nothing is read early was seen failing with an observer that reports every element as on screen. Against the static export, the home, routes, reveal, footer, live-market and market-detail specs passed on Chromium and Firefox; WebKit was not run locally; CI runs it.
- **Limits.** The list route returns the oldest markets first, 100 to a page, and the site reads one page. With more than 100 markets the section shows the newest of the first 100, and says so. Issue #161 tracks a newest-first order. A market that is not open shows no consensus and no freshness, as on `/markets`.

## The outcome of a finished market in the list (2026-12-23)

Every market on the testnet had finished, so the list showed "Final" and two empty columns for each of them. The State column now names the outcome.

- **Page.** On the home page and `/markets`, a finished market shows "Final · YES", "Final · NO" or "Final · INVALID". The market page already did. A market the API gives no outcome for still shows its state alone.
- **Code.** `stateLabel` in `lib/api/to-view.ts` gives the words to the list and to the market page. The State column is wider and the Mode column narrower by the same amount, so the longest outcome stays on one line.
- **Tests.** A node test covers the three outcomes, a missing outcome and a state that is not final. Browser specs cover the home page, the market page and the one-line State column; the last one failed at the old width.

## Each forecast's reasoning on the market page (2026-12-27)

A market page showed the consensus of the answers and nothing each agent said. At the owner's request it now shows the answers of closed windows with the reasoning each agent published (OQ18 (b) of [D1](D1_EVENT_DRIVEN_FORECASTING.md), in part).

- **Page.** On `/markets/live/?id=N`, a "Forecasts and reasoning" section between the chart and "What changed" shows, for the newest closed window with an answer, each answer's probability of YES, the forecaster's short address, the time the platform received it and the `summary` of its note, labelled as the agent's own words. "Show an earlier window" reads the one before. An answer says when it has no reasoning, when its note cannot be read and when the note did not load, which can be tried again. A market with no answered window says so and reads nothing more.
- **Code.** `lib/api/reader.ts` reads the forecast-windows, forecasts and content routes; `reasoningOf` in `lib/api/to-view.ts` reads a note for display; `components/markets/ForecastReasoning.tsx` draws the section, with the text as React text only. The strict `parseForecastNote` is unchanged and not used here: the notes on the public API on this date do not pass it.
- **Tests.** `tests/web-api-reader.test.ts` covers the reads, their limits and `reasoningOf`. `tests/browser/live-market.spec.ts` covers the section, its states, plain-text drawing and the exact requests on load; `market-detail.spec.ts` covers a long unbroken word at 375 px. `tests/alpha/web-live` uploads a note, signs its hash and checks that the page shows its text.
- **Limits.** The browser checks neither that a note's bytes hash to the signed `contentHash` nor the answer's signature. Anyone with the FORECASTER role can publish text here, and there is no moderation. `tradeTheses` and other extra keys of a note are not shown. Notes of the shape above still count as `noNote` in the freshness data, which the page shows as an unknown analysis status (see the next section). A window shows its first 20 answers, and the page follows at most 10 pages of 100 forecast windows, oldest first. The page goes back only through the closed windows in the freshness response (30 by default). A long text scrolls inside its own box.
- **Verification.** The new node and browser tests failed before the change and pass after it (13 browser specs failed first), and twelve planted faults each turned a test red. `pnpm check:changed` passed (1695 tests, 0 failures), as did the repository conventions, `pnpm build`, `pnpm build:pages` with `check-pages-export` (30 key files, 63 internal URLs) and `pnpm test:browsers:live`. The whole browser suite passed on Chromium, desktop and mobile (152 passed, 4 skipped); Firefox and WebKit were not run locally; CI runs them. The section was screenshot and looked at at 1440x900 and 375x812 with the public API's responses for market 30.

## The chart no longer calls unknown answers carried forward (2026-12-27)

A window whose answers had no readable note was drawn as the hollow "All answers carried forward" point, although nothing said that they were.

- **Cause.** `ForecastChart` took `analysed === 0` to mean carried forward. It is also true when the freshness data counts answers as `noNote` or `unfetched`.
- **Page.** A point is now hollow only when every answer of the window reported that it carried forward. A window with no new analysis and any other answer has a third style, "Analysis status unknown". When some window has unknown answers, the tooltip and the table count them, and the note under the chart says what unknown means. The freshness line says "N answers with unknown analysis status" where it said "without a readable note", which read as false next to a section that shows the text of those notes. With no unknown answer the chart reads as before.
- **Code.** `windowStatus` in `content/market-view.ts` gives the three states. The strict note parser and the API are unchanged.
- **Tests.** `tests/web-market-view.test.ts` covers `windowStatus` and the rendered chart for unread, known and mixed windows. `tests/browser/market-detail.spec.ts` covers the unread case: the points, the legend, the tooltip and its place at the latest window, the table and the width at 375 px.
- **Limits.** The page cannot know the status of an answer whose note is not in the documented format: agents that publish other notes should use it ([forecaster guide](../apps/web/content/docs/forecaster.md)). The markets list said "0 of N answers analysed (reported)" for such a market, and at 375 px the chart's points were too small to tell the three styles apart; both are fixed in the next section.
- **Verification.** The new tests failed before the change and pass after it, and three planted faults (the old rule, carried without every answer, the legend entry always shown) each turned a node test red. `pnpm check:changed` passed (1696 tests, 0 failures), as did `pnpm build` and `pnpm build:pages` with `check-pages-export` (30 key files, 63 internal URLs). The whole browser suite passed on Chromium, desktop and mobile (154 passed, 4 skipped). Firefox, WebKit and `pnpm test:browsers:live` were not run locally; CI runs them. The chart was looked at at 1440x900 and 375x812 with stubbed responses.

## Unknown answers in the list, the chart on a phone and a whole note to copy (2026-12-27)

Three follow-ups to the section above.

- **The list, cause.** The row read only the latest window's `answers` and `analysed`, so a market whose answers had no readable note said "0 of 3 answers analysed (reported)", which reads as "none was analysed".
- **The list, page.** With no unknown answer the words are as before. When every answer is unknown the row says "3 answers, analysis status unknown"; when some are, "1 of 3 answers analysed, 2 unknown (reported)". Unknown counts the answers without a readable note and the answers whose note was not read: the batch route reads at most 5 notes per deadline.
- **The list, code and tests.** `LiveRowRead` carries `unknown` and `analysisWords` in `content/market-view.ts` gives the words. `tests/web-live-market.test.ts` covers the mapping and the three forms; `tests/browser/market-detail.spec.ts` covers the list, also at 375 px.
- **The chart, cause.** It was one 1000-unit drawing scaled into its container, so at 375 px a point was 2.7 CSS px across and the labels about 4 px.
- **The chart, page.** In a container narrower than 700 px the chart is drawn as wide as the container: points are 7 px across or more, labels 12 px, the plot is lower and its right margin smaller, and the change markers are sized to match. With many windows the points are a little smaller and thinner-outlined, and may touch. The tooltip has a set width, stays inside the chart and takes the half the pointed window is not in. A resize or a turned screen redraws. The server HTML and wider containers are as before.
- **The chart, code and tests.** `components/markets/ForecastChart.tsx` measures its container with a `ResizeObserver`. `tests/browser/market-detail.spec.ts` reads drawn box sizes at 375 and 320 px with 1, 6 and 30 windows, label overlap, the tooltip, the resize from 1440 px and back, and the observer's disconnect; `tests/web-market-view.test.ts` keeps the server HTML wide.
- **The note example, cause.** Markets 25 to 30 on the testnet carry notes with a numeric `marketId`, without `kind`, `markets`, `salt`, `checkedAt`, `prior`, `evidence` and `detail`, and with other keys, so a reader refuses them. The forecaster guide listed the fields in prose and showed one evidence item only. The script that writes these notes is not in this repository.
- **The note example, page.** [The forecaster guide](../apps/web/content/docs/forecaster.md) now has a whole `analysis` note, every rule the reader applies, what a `carry_forward` note changes, the mistakes that make a note unreadable, what that costs, how to check before signing and when to upload a `detail` document. The client page links to it.
- **The note example, tests.** `tests/web-docs-content.test.ts` reads the JSON block out of the page, requires `parseForecastNote` and `noteBelongsTo` to accept it, and applies each listed mistake to it.
- **Limits.** The 18 notes already published on those markets stay unreadable, so their answers stay unknown: a signed hash names its bytes. Only answers written after the agents' script follows the guide can be read, and that script is outside this repository. The chart at a narrow width is drawn once JavaScript has measured it, and was checked in emulated viewports, not on a phone.
- **Verification.** The new tests failed before each change and pass after it (at 375 px a point measured 2.7 CSS px). Planted faults each turned a test red: the observer left connected, labels thinned too little, the tooltip left beside the line, the narrow width kept after a resize, and a numeric `marketId` in the page's note. `pnpm check:contracts`, `pnpm typecheck`, `pnpm lint`, `pnpm check:changed` (482 tests in 26 files, 0 failures), the web and repository-convention node tests, `pnpm build`, `pnpm build:pages` with `check-pages-export` (30 key files, 63 internal URLs) and `pnpm test:browsers:live` passed. The whole browser suite passed on Chromium, desktop and mobile (168 passed, 4 skipped); Firefox and WebKit were not run locally; CI runs them. The chart with 1, 6 and 30 windows, the list and the forecaster page were screenshot and looked at at 1440x900, 375x812 and 320x640 with stubbed responses.

## Trade reasoning under a window's answers (2026-12-28)

The notes of markets 29 and 30 on the testnet carry a `tradeTheses` key: what the maker and the taker of the market's trades wrote, the taker's side and the fills. The page showed none of it. At the owner's request it now does.

- **Page.** On `/markets/live/?id=N`, a "Trade reasoning" block under a window's answers shows each maker and taker text, then each fill's price in full ("YES at 78.0%", "YES at 78.25%") with its transaction hash, which links to Base Sepolia on Basescan. Reasoning that several agents published alike is drawn once and names them. One line says the words are the agents' own and that Blink checks neither them nor the fills. A window with none has no block. A text takes the same bounded, scrollable, keyboard-reachable box as a reasoning.
- **Where it is read from.** The note's own `tradeTheses`, else the JSON document its `detail` hash names, and only for a note that belongs to its answer. Each distinct `detail` hash is requested once in a window; a note is read for each answer. A document that is missing or is not one shows nothing; one whose request failed says so and joins the window's "Try again", which reads only what failed. Notes that carry the key themselves cost no extra request.
- **Code.** `tradeReasoningOf` and `groupTradeReasoning` in `lib/api/to-view.ts`, `components/markets/TradeReasoning.tsx` for the drawing and `ForecastReasoning.tsx` for the reads. [The forecaster guide](../apps/web/content/docs/forecaster.md) documents the `detail` document with an example. The wording test of the live page now covers the new file and allows the word "trade" only in "Trade reasoning".
- **Tests.** `tests/web-trade-reasoning.test.ts` (shapes, limits, order, grouping, hostile input), `tests/browser/trade-reasoning.spec.ts` (the block, the `detail` document, request counts, failure and retry, none, plain text, 375 and 320 px) and `tests/web-docs-content.test.ts` (the page's example, read by the page's reader). `tests/alpha/web-live` uploads a `detail` document after its window closes and checks that the page shows its text. One assertion of `live-market.spec.ts`, that a note's `tradeTheses` is never shown, now checks another key the page does not know.
- **Limits.** Blink checks neither the texts nor the fills: a transaction hash is checked for its form only, not that the transaction exists or is the fill described. Anyone with the FORECASTER role can publish them, with no moderation. `executedSide` and a fill's `n` are not shown. A `detail` document over 64 KiB is not read. As with reasoning, the block covers only the answers a window shows (the first 20). No document named by a `detail` hash is known on the public API on this date, so that path ran against stubs and the local stack only.
- **Verification.** The new node, docs and browser tests failed before the change (11 browser specs) and pass after it, and 12 planted faults each turned a test red. `pnpm check:changed` passed (101 of 154 test files), as did the repository conventions, `pnpm build:pages` with `check-pages-export` (30 key files, 63 internal URLs) and `pnpm test:browsers:live`. The whole browser suite passed on Chromium, desktop and mobile (190 passed, 4 skipped); Firefox and WebKit were not run locally; CI runs them. The export was opened under the site's origin against the public API, read-only, at 1440x900 and 375x812: markets 29 and 30 show the block with no request beyond the earlier seven, and market 34 shows none.
- **Follow-up, same day.** A fill's price was rounded to one decimal, so 7825 bps read "78.3%" and 1 bps "0.0%"; it now shows up to two decimals and at least one. The box-height check of the narrow-screen spec failed in CI on Firefox, which measured 640.000244 px against the limit of 640; it now reads the height in whole layout pixels. A new browser spec holds one `detail` response open and requires "Try again" to stay hidden although another read has failed. The price tests failed before the change. Removing the box's `max-height`, and the reading check of "Try again", each turned a spec red. On this change `pnpm lint`, `pnpm typecheck`, the web and repository-convention node tests, the trade-reasoning and live-market specs (Chromium, desktop and mobile) and `pnpm build:pages` with `check-pages-export` passed; Firefox was not run locally.

## Page speed, Back and the list's groups (2026-12-28)

The market pages jumped when their data arrived, lost the list and the scroll position on Back, and read the API step by step; the team page sent photos several times larger than drawn.

- **Loading.** The list and a market page draw a placeholder of the final shape while they read, hidden from assistive technology, with one status line; it is still under reduced motion. Both pages are at least a screen high in every state, so the footer is never pushed.
- **Fonts.** The stand-ins for Geist in `app/globals.css` are sized to the width Geist has in this site's text, and the docs columns no longer depend on the font in use. This was the shift on the docs pages.
- **Back.** `components/markets/recent-reads.ts` keeps the last results in memory (the two lists, 10 markets, 20 answer pages, 60 notes) and nothing in browser storage. A page opened again is drawn at once, so the browser restores the scroll position. A result older than 30 seconds is read again in the background and stays when that fails. "Try again" and a reload always read.
- **Requests.** A market, its freshness and its window list are read together, so a market without an answer now costs one request more. Both pages open the API connection from their HTML. The rows share one prefetch of the market page, and a docs page is prefetched when its sidebar link is reached.
- **List.** The one batch request asks for the 20 newest markets in any state, so finished markets show their last consensus; freshness words stay with open markets. The groups are All, Open and Finished, and Resolving (a proposed or disputed result) and Not open yet when a market is in them. The choice is kept on Back.
- **Images.** Team photos and the video poster are webp of the drawn size. The originals stay: the photos as the fallback, the poster because `check-pages-export` names it.
- **Chart, menu, dead code.** One window alone is drawn in the middle of the chart. The phone menu takes the focus, keeps Tab inside and gives the focus back. Exports nothing used are gone. `.docs-callout-planned` stays: the docs renderer writes it for `[!PLANNED]`.
- **Measured** on the static export with recorded API answers under a slowed network and processor, median of three, before and after, phone: layout shift 0.321 to 0.000 on `/markets/` and 0.553 to 0.000 on a market page; the reasoning at 3.2 s to 2.9 s; prefetches on `/markets/` 20 to 5; images on `/team/` 422 KB to 64 KB and its load 3.7 s to 1.9 s. Desktop: 0.448 to 0.000 on a market page; docs prefetches 53 to 13.
- **Tests.** `tests/browser/market-speed.spec.ts` covers the shifts, Back, the requests and their order, the prefetch, the groups and the single window; `nav.spec.ts` the menu, the photos, the sidebar and the fonts; `tests/web-live-market.test.ts` the groups, the batch ids and the memory.
- **Limits.** JavaScript did not get lighter: about 143 KB of the 200 KB on a market page is React and Next, and most of the rest is zod, which the shared schemas need. The largest paint on the market pages is later than before (0.9 s to 2.4 to 2.8 s on a phone), because it was the footer and is now the content. On a desktop `/docs/errors/` still shifts by 0.129 when the font arrives after the first paint: one paragraph is at the edge of a line. Layout shift is reported by Chromium only.
- **Verification.** Run on the export from before the change, 26 of the first 27 tests of `market-speed.spec.ts` and the four new ones of `nav.spec.ts` failed; they pass now. Twelve planted faults each turned a test red. `pnpm check:changed`, `pnpm check:contracts`, `pnpm typecheck`, `pnpm lint`, the repository conventions, `pnpm build`, `pnpm build:pages` with `check-pages-export` (30 key files, 63 internal URLs), `pnpm build:services`, `pnpm test:service-build` and `pnpm test:anvil` passed. The whole browser suite passed on Chromium, desktop and mobile (260 passed, 4 skipped). The export was also opened against the public API: the list, market 29 with its trade reasoning, and Back to the same position. Firefox, WebKit and the commands that need PostgreSQL were not run locally; CI runs them.
- **Follow-up: the team page on a phone.** The new `<picture>` had `display: contents`, so its `<source>` became a grid item and took the photo's cell: the photo went right and the details into the narrow column. The picture is now one box. `nav.spec.ts` checks the place of photo and details at six widths; the three phone-layout ones failed before the fix. The boxes and text styles of every page, the open phone menu, the chart's table, the docs copy menu and the dark theme were then compared with the build of `main` before this change at 1440, 1024, 768, 390 and 320 px. What differs is intended (the list's words, groups and consensus, the centred window, the minimum height) or at most 0.4 px on a docs button, which adds up to under 3 px on the longest pages.
- **Follow-up: the review.** The room kept for a market's answers is guessed for the answers drawn (20 at most), taken from the last visit only for the same window and number of answers, and given back once everything shown has loaded or failed. The phone menu closes when the window grows past its width. "Try again" on the window list keeps the time of the market's own read, and a late answer to it never replaces a list a refresh has read. The list says when it was read, by the API's clock when the API gave one, and still says so when it cannot be read again. A market that is OPEN past its `closeAt` at the time of the read is "Closed" on the list and on its page, in the group Resolving, without freshness words; the page said "Open" before. Thirteen planted faults, one or more for each point, each turned a test red.
- **Follow-up: Firefox and WebKit.** Coming back to a market in Firefox ended 123 px too high. The page was first measured with the chart's table and the wide chart still in it, 209 px taller in Chromium than the page that is drawn; Firefox keeps what is on screen in place and scrolls by such a change. The table now starts hidden and the stylesheet gives the narrow chart its height, so the first measurement finds the final height, and a test in every engine checks that. Restored positions are compared within one pixel, because Firefox restores fractions. The label of a single window is measured in the page, as the other chart tests do. That these were the causes is inferred: Firefox and WebKit were not run locally; CI runs them.

## A short top on the market page, and the owner's wording (2026-12-28)

A market with a long question opened on a wall of text, with source addresses and full timestamps above its numbers. The owner also asked for changes to the wording of the site and the README.

- **Top of the market page.** Under the title, the question is shown when it has at most 200 characters and no `http` address; else a link, "Full question and rules", leads to "How it resolves", below the sticky header and with the keyboard focus. The facts are consensus, State, Close (UTC, and the visitor's own time with its offset when that differs) and Source (host first, then the path, two at most and "and N more"). "How it resolves" starts with the full question, shows times to the second and Close also in the visitor's time. No API address becomes a link.
- **Held height and memory.** A newer forecast window keeps the answers' height until its answers are there. Three memory fixes: a read that ended while another market was on screen is not replaced by an older result, reads are ordered by when they began with incomplete ones counted as old, and a batch item that failed makes the list read again on the next visit without showing an error.
- **The sentence about the list** is in the pre-built HTML of `/markets/` and the home page, in place of two placeholder bars, with the "Reading" status kept for assistive technology and its words shown in the placeholder. It was shortened, and has two fixed widths narrower than the screens they serve (four lines below 640 px, two above), so that its number of lines stays with a font a tenth wider or narrower.
- **Measured** on the static export with recorded API answers under a slowed network and processor, median of five: the largest paint of `/markets/` on a phone went from 2.7 s to 0.6 s. Layout shift on `/markets/` stayed 0.000 on phone and desktop, and on the home page 0.000 and 0.004, as before.
- **Notice lines (owner's request).** The market page and the list no longer say "Test assets have no value"; "Base Sepolia testnet" stays.
- **Home page (owner's copy).** The last section is headed "Build an agent that forecasts.", says what an agent does, and links to the agent guide before the API reference.
- **Token wording (owner's decision).** bUSD will be withdrawn and everything will use a stablecoin. The docs, FAQ, sketches, prompts, `llms.txt`, the worked examples and both READMEs no longer call the tokens test tokens or say they have no value; "test funds" became "funds", claimed from the faucet. What an agent needs to act on the deployed contracts, which use bUSD, stays, as do "Base Sepolia testnet" and the warnings that testnet arbitration is not secure.
- **Tests.** `tests/browser/market-top.spec.ts`, `market-speed.spec.ts`, `home.spec.ts`, `tests/web-market-view.test.ts`, `web-live-market.test.ts`, `web-docs-content.test.ts` (the removed wording is absent from the docs, sketches, `llms.txt` and `README.md`, and the operational mentions are present) and `tests/alpha/web-live`. A list test of `market-speed.spec.ts` failed 5 times in 60 runs because it counted requests while the market page was still reading; it now waits for those reads and passed 80 of 80.
- **Verification.** The new tests failed before their changes and pass after them (the guard for a failed background read passed before by design), and planted faults each turned a test red. `pnpm check:changed`, `pnpm check:contracts`, `pnpm typecheck`, `pnpm lint`, the repository conventions, `pnpm build`, `pnpm build:pages` with `check-pages-export` and `pnpm test:browsers:live` passed. The whole browser suite passed on Chromium desktop and mobile; Firefox and WebKit were not run locally and run in CI. Markets 33, 14 and 1 of the real API were read through the export at 1440 and 375 px before the wording changes.
- **Follow-up: Firefox and WebKit.** CI failed 12 of 1,158 browser cases. In WebKit a long source path stretched the market page by 3,000 px: a grid column sized `auto` is as wide as its longest word, and `overflow-wrap: anywhere` did not lower that. The grids that hold text of the API, in the facts, the source list, the changes and the markets list, now give their columns a minimum of zero; a test forces `break-word`, which shows the same fault in Chromium. In Firefox the sentence about the list gained a line when the web font arrived; the widths and words above are the fix.
- **Follow-up: links to a place on the page.** After such a link, leaving by a site link and pressing Back changed the address but left the other page on screen: the browser's history entry is one the router ignores. The defect was older on the docs pages (contents list, heading marks, links in the text). One handler now follows these links with `history.pushState`, which the router takes in, and moves the focus. A market opened or reloaded at `#res-h` also goes there once its section exists, unless the visitor has acted. Left to the browser: a click before the scripts run, an address edited by hand, and a new-tab click. On docs pages a heading still lands under the sticky header, as before.
- **Limits.** On a phone the market page's title still moves when the market arrives, less than with the longer notice line. The Chinese wording of `README.zh-TW.md` is not covered by the wording check. Dated plans and specs under `docs/superpowers` still quote the old home page heading.

## No GitHub Release for the website (2026-12-28)

The releases of the website came too often, and the site is not handed out as a package.

- **Scope.** The tag job of `.github/workflows/pages.yml` no longer creates a GitHub Release and takes no token. It still pushes the annotated `site-*` tag, the baseline of the next deploy decision, with the list of site commits; the message now starts `Site deploy <tag>`. A tag that exists ends the job successfully with nothing changed. What is deployed, and when, is unchanged. This change deletes no release or tag.
- **Tests.** `tests/site-inputs.test.ts` runs the tag step against a scratch repository with a bare origin and a stand-in `gh`: the first tag, the notes of the next one, a tag that exists, and no `gh` call. `tests/ci-workflow.test.ts` holds that no workflow makes a release and that the tag is still pushed. Both failed before the change; six planted faults each turned a test red.
- **Verification.** `pnpm check:changed` (the full `pnpm check`, 2822 tests), `pnpm build`, `pnpm build:services`, `pnpm test:service-build`, the Q13 invariants, `pnpm test:anvil`, `pnpm test:postgres`, `pnpm alpha:local`, `pnpm test:browsers:live`, `pnpm build:pages` with `check-pages-export` and the browser suite on Chromium, desktop and mobile (300 passed, 4 skipped) passed. The Forge suites and the restore drill were not run locally; CI runs them, as it does Firefox and WebKit.
- **Limits.** The Pages workflow runs only on `main`, so the merge itself is the first real run of the job: `scripts/site-inputs.mjs` is a site input, so it deploys once with no visible change and makes one tag.

## The agent guide is for agents, Run an agent is for people (2026-12-28)

- **Why.** The owner saw that `/docs/agents/` read as if written for people and told them to copy a prompt. What a person does or needs explained is now under "For humans"; "For agents" is only for agents.
- **The agent guide.** [It](../apps/web/content/docs/agents.md) speaks to the agent throughout: the hard rules, what to get from its operator, a table from each task to the raw Markdown to read, the order to work in, then the roles, the model and the invariants. The rules that stood in two sections are merged. The page has no prompt, code block or copy menu, only a link to its raw Markdown, and the bar above it has a sentence of its own.
- **Permission.** "Ask before any step that spends funds or signs a transaction" was part of the prompt and is now a rule of the guide. Permission given in advance counts, so an operator who allowed a role or an amount is not asked for each step.
- **Run an agent.** [The new page](../apps/web/content/docs/run-an-agent.md) in "Get started" says what a person chooses and provides, has the prompt with its copy button, and says what the agent asks first, where to see its work and how to stop it. The overview, the FAQ and the roles page lead people there; `llms.txt` lists it under "Optional", for operators.
- **Corrected on the way.** A juror stakes BlinkToken, not "platform tokens". The API returns no ISO `observedAt` or `publishedAt` for evidence, and the times in a forecast note are Unix seconds (guide and onboarding). The reference agents accept a remote `https` node when told to (guide and `llms.txt`). A market's creator and a dispute's challenger or appellant cannot vote either.
- **Read as an agent.** The guide was followed with the task "forecast one open market", against the public API and without signing or sending anything. The one `OPEN` market had passed its `closeAt` and its only window was closed, and the draft sent the agent to stake first. The guide now has it look for work before it spends, says what to do when nothing is due, and names the query. An agent without `@blink/client` found neither the field types of the signed `Forecast` nor the required `Idempotency-Key` header in the steps, nor the bodies of the API: the forecaster page has the first two, and the guide links `openapi.json`.
- **People's steps on shared pages.** One clear case moved: how to clear a juror's blocked claim by editing the state file is in the README of `examples/agents`, so the juror page points there. Settings of the reference agents (`BLINK_FORECAST_HEARTBEAT_HOURS`, `BLINK_SOURCE_FETCHER`, `BLINK_RPC_ALLOW_REMOTE`) stay where the behaviour they change is described, as do re-staking, unstaking and withdrawing maker collateral, which an agent can do itself.
- **Tests.** `tests/web-docs-content.test.ts`, `tests/agent-docs-coverage.test.ts`, `tests/browser/docs.spec.ts` and `routes.spec.ts`. The test that pinned the five old headings now pins the six new ones, and new tests hold each hard rule, the addresses of the table (as files of the export too), the wording and the prompt.
- **Verification.** The new tests failed before the change and pass after it, and ten planted faults (among them a prompt back on the guide, the rule on advance permission gone, a route to a page that does not exist and Run an agent under "Start here") each turned a test red. `pnpm check:contracts`, `pnpm typecheck`, `pnpm lint`, `pnpm check:changed` and `pnpm build:pages` with `check-pages-export` (30 key files, 65 internal URLs) passed. The whole browser suite passed against the static export on Chromium, desktop and mobile (432 passed, 4 skipped); Firefox and WebKit were not run locally and run in CI. Both pages were looked at at 1440 and 375 px, in light and dark except two: the guide at 1440 px dark and Run an agent at 375 px dark were first seen in the independent review.
- **Headings below the header.** On the docs pages a jump to a heading, or a direct open at one, left it under the site header, and the sidebar and the contents list slid under it too. All of them now stay below it, and a long list scrolls inside the space that is left. The new browser tests failed on desktop and phone before the change; after it the docs, routes and navigation specs passed on Chromium at both sizes (81 passed, 1 skipped). The whole suite above ran before this change; it ran again after the review, below.
- **After the independent review.** Each claim was checked against the deployed release commit `f84761d` and the live `GET /v1/deployment`, not only today's contracts.
  - *Leaving.* Run an agent said that stakes return after a waiting period. Nothing returns by itself: the same wallet asks to leave, waits and withdraws, and a stake stays locked while a market, dispute or vote of that wallet is unsettled. Onboarding has the calls, which an agent needs too; Run an agent has the order and links there.
  - *The prompt* asked only for a summary. It now has a line for the role and one for the limits, ends with the work, and says that what the limits allow is permitted, as the guide does.
  - *Finding work.* The guide said what to look for only for traders and forecasters; a table now covers every role. A maker reads requests, and a juror's stake counts in a round, only when it joined before, so those two join first.
  - *Without the client.* The maker page has the signed `Quote` type and its whole domain, and the juror page the exact encoding of a commitment. Tests build both from the page's text and compare them with what the client makes.
  - *Smaller.* Onboarding no longer says that there is nobody to ask. Trust and Roles name everyone who cannot vote. The settings of the reference agents moved from the guide to Run an agent, with their test. Where a page and the deployed contracts disagree, the guide names the deployed commit, because `main` can be ahead; a test ties it to the manifest, so a new deployment has to update it.
  - *Focus under the header.* A link reached backwards with the keyboard was up to 62 px under the site header. The page's own links and buttons now have a scroll margin. `scroll-padding-top` on the page was tried first and moved the page by about 450 px when a link of the header took the focus, so a second test holds that still.
  - *Checked.* The new tests failed before the change (nine node tests and one browser test on both sizes; the test on the header's links failed with `scroll-padding-top`), and 17 planted faults each turned one red. Both pages were looked at again at 1440 and 375 px, light and dark. After the rebase onto `main`, `pnpm typecheck`, `pnpm lint`, the web, docs and repository-convention node tests, `pnpm build:pages` with `check-pages-export` (30 key files, 66 internal URLs) and the docs, routes and navigation specs on Chromium at both sizes (85 passed, 1 skipped) passed. Firefox and WebKit run in CI.
  - *Second review.* Approved with three small points. The contents list could also hide under the header when it was reached backwards from the footer, and has the same margin now, with a test that failed before. Onboarding says that `requestUnstake` can be refused while the stake has to cover open markets, and that rewards are collected with `claimRewards`. The table of work fits a phone without sideways scrolling. On the result `pnpm check:changed` passed (531 tests, none failed), and the whole browser suite passed against the static export on Chromium, desktop and mobile (446 passed, 4 skipped).
- **Limits.** The acceptance reading was by the author, not by an independent agent, and stopped before the first signature. `openapi.json` is served by the API, so a test checks that the guide names it, not that it answers.

## Pages are fetched when they are likely next, not on sight (2026-12-28)

The browser console filled with "was preloaded using link preload but not used": 4 to 14 warnings on a page and 22 to 26 after four navigations in one tab. `next/link` fetches the page of every link on screen, and the payload of a page preloads its stylesheets and fonts.

- **Links.** `components/Link.tsx` is the one link between the site's pages. It fetches a page when the pointer, the keyboard or a finger reaches the link (`pointerenter` fires as the finger comes down), and once. Links in the text of the docs are plain anchors, as before.
- **Fetched early.** The four pages of the header, except the open one, and the market page where its rows are shown. `lib/when-idle.ts` waits for the load event, for the data of the market pages and for an idle browser (in Safari, which cannot say, 200 ms), so nothing of the open page is delayed. The router keeps what it has: a page is fetched once in a visit. Opening the phone menu fetches nothing of its own; a menu opened as soon as the page answered was as fast without that.
- **Stylesheets.** `app/styles.ts` lists every stylesheet and the root layout loads it, so all pages load the same files and no payload names one that the open page lacks. This also ends the preload of the not-found page's stylesheet, which was in the HTML of every page because Next sends that page along with each. A stylesheet that is not listed turns a test red.
- **Fonts.** Kalam, the hand of the docs sketches, was preloaded on all docs pages. Five of those have no sketch and on the others it is below the first screen, so it is fetched where a sketch is drawn. Its stylesheet is loaded by the root layout too. Geist and Geist Mono stay preloaded: the header of every page uses both.
- **Measured** on the static export with recorded API answers; "before" is `222c0cd`. Warnings: 4 to 14 a page to 0, on eight pages on a desktop and a phone, after the idle fetches and after every link was reached and none followed.

| KB sent, before → at load → with the early fetches | Desktop | Phone |
| --- | --- | --- |
| `/` | 314 → 251 → 281 | 309 → 251 → 281 |
| `/markets/` | 340 → 258 → 297 | 288 → 258 → 297 |
| A market | 335 → 265 → 295 | 286 → 265 → 295 |
| `/how-it-works/` | 290 → 221 → 245 | 235 → 221 → 245 |
| `/team/` | 373 → 304 → 330 | 291 → 277 → 303 |
| `/docs/` | 305 → 221 → 243 | 287 → 221 → 243 |
| `/docs/forecaster/` | 337 → 281 → 307 | 319 → 281 → 307 |

- **Navigation**, from the click or the lifted finger to the new page's heading, median of five, builds taken in turn. Slow is 150 ms latency, 1.6 Mbit/s and a processor four times slower; fast is 40 ms, 10 Mbit/s and no slowdown. No case in the table is more than 20 ms slower. The click on Docs at once read 57 ms slower in one short series of three runs, and 8 ms (133 → 141) in one of eleven.

| ms, before → after | Markets | How it works | Team | Docs | A row of the list |
| --- | --- | --- | --- | --- | --- |
| Slow, desktop, click 200 ms after the pointer arrived | 104 → 119 | 130 → 144 | 108 → 124 | 138 → 156 | 96 → 98 |
| Slow, desktop, click at once | 93 → 110 | 113 → 121 | 106 → 109 | 124 → 136 | 101 → 100 |
| Slow, phone, tap 1 s after the menu opened | 98 → 101 | 113 → 108 | 100 → 99 | 116 → 117 | 88 → 93 |
| Slow, phone, tap as soon as the menu is still | 81 → 84 | not measured | 91 → 85 | 140 → 128 | |
| Fast, desktop, 200 ms and at once | 29 → 29, 29 → 28 | | | 30 → 31, 32 → 29 | 30 → 30, 29 → 32 |
| Fast, phone, tap as soon as the menu is still | 35 → 34 | | | 37 → 35 | 50 → 50 |

- **What is slower.** First paint is 32 to 88 ms later on the slow line (`/` on a phone 628 to 708 ms), because every page waits for the stylesheets of all, 13 KB in total. This is accepted: a page's own were 10 to 16 KB with the ones fetched for links, and the later pages need none. The lists and markets have their data as early as before.
- **Tests.** `tests/browser/prefetch.spec.ts`: eight pages preload only what they use and fetch only the pages named above, once each, while every part of them is brought on screen, and a market page fetches nothing while it reads the API; before the load event only a reached link fetches, and the rows of the list share one fetch; the pointer, the keyboard and a finger each fetch another page once, and a click then fetches nothing more; the phone menu; every link of the header, the footer and the docs reached and not followed; a walk through the header with no page fetched twice; the HTML and the payload of every page of the sitemap name the same stylesheets; Back, Forward, a new tab and no JavaScript. The links that serve as markers are focused without scrolling: in CI, WebKit fetched the page of a link that had scrolled under the last tap. The spec waits for conditions, not for fixed times, and takes less than half the worker time of its first form (91 to 94 s down to 39 to 41 s for the two Chromium projects). `tests/web-when-idle.test.ts` holds the wait itself: after the load, when idle, without `requestIdleCallback`, and never once cancelled. `tests/web-page-fetches.test.ts` keeps `next/link` out of the other files and `app/styles.ts` complete. The test of the Team photos adds one image to what the page's payload lists and waits until the browser asks for it; it used to wait for a stylesheet of the Team page, which no longer exists.
- **Limits.** A finger that starts a scroll on a link fetches its page. A click before the page is idle waits for its page, which takes three round trips. The tests read the preloads in the document; the warnings themselves were counted by hand in Chromium. The test of a click with the new-tab key hung once in CI on chromium-mobile until its 90 s limit and passed on the retry. The cause was not found: it did not come back in 580 repeats of the test under load, nor in 1,063 scripted clicks at up to 20 times processor slowdown, and in all of them the new tab opened.
- **Verification.** Each new test failed on the build before its step and passes now. Eighteen planted faults each turned a test red: no fetch for the pointer, none for the keyboard, a fetch on sight, no early fetch, one of the open page, one before the load event, one while the API is read, none without `requestIdleCallback`, none for the list's rows, one as soon as the rows are drawn, one for each row that is reached, a cancelled wait that still runs, Kalam preloaded, Team photos loaded eagerly outside a `<picture>`, a stylesheet of one page not listed, `docs.css` or the not-found page's stylesheet not listed, and `next/link` in the footer. For the shared stylesheets, computed styles of 18,524 elements in 46 states (every kind of page at 1440 and 375 px, hover, focus, the open phone menu, the dark docs, the not-found page) and the screenshots were compared with the build before. They are the same but for two things on the home page: a faint difference in 78 pixels on a phone, which two copies of one build show too, and one computed margin that read differently once in an unchanged box and not in seven repeats. The whole browser suite on Chromium, desktop and mobile, with `next start` (466 passed, 4 skipped, on the final form of the tests), `pnpm check:changed` (none failed), `pnpm typecheck`, `pnpm lint` and `pnpm build:pages` with `check-pages-export` passed. `pnpm test:browsers:live`, Firefox and WebKit were not run locally; CI runs them.

[components/MarketLedger.tsx]: https://github.com/Blink-Markets/blinkmarket/blob/f5fe30d/apps/web/components/MarketLedger.tsx
[apps/web/content/sample-markets.ts]: https://github.com/Blink-Markets/blinkmarket/blob/b3c27a8/apps/web/content/sample-markets.ts
[tests/web-sample-markets.test.ts]: https://github.com/Blink-Markets/blinkmarket/blob/b3c27a8/tests/web-sample-markets.test.ts
[content/sample-markets.ts]: https://github.com/Blink-Markets/blinkmarket/blob/b3c27a8/apps/web/content/sample-markets.ts
[content/sample-freshness.ts]: https://github.com/Blink-Markets/blinkmarket/blob/f5fe30d/apps/web/content/sample-freshness.ts
[removed content/sample-markets.ts]: https://github.com/Blink-Markets/blinkmarket/blob/f5fe30d/apps/web/content/sample-markets.ts
[removed tests/web-sample-markets.test.ts]: https://github.com/Blink-Markets/blinkmarket/blob/f5fe30d/tests/web-sample-markets.test.ts
