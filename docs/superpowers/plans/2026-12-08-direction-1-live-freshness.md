# Direction 1 live freshness: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The public website shows real testnet markets, not only the six labelled samples. A market page and a section of the `/markets` list read the public API in the visitor's browser. To make that affordable, the API gets a read-only freshness route that is computed on the server with the same functions as `@blink/client`. No contract change.

**Tracking issue:** #33, sections 1 and 2. Section 3 of that issue (fetcher gaps, content-store link, kept intents) is not part of this plan.

**Plain terms used below.**
- **Freshness** is how recently forecasters answered a market and which sources they reported as changed (defined in `docs/D1_EVENT_DRIVEN_FORECASTING.md`).
- **CORS** is the browser rule that a page from one origin (`https://blinkmarket.xyz`) may read another origin's data (`https://api.blinkmarket.xyz`) only if the other server sends headers that allow it.
- **Static export** is the website build that produces plain files for GitHub Pages: there is no server, so every page is either pre-built or drawn in the browser.
- **Batch route** is one request that answers for several markets, so the list page does not make one request per market.

## Decision record

Decided by the user on 2026-12-08 (issue #33, comment of the same date). They are recorded here as decided; nothing in this plan reopens them.

1. **OQ9 becomes (b), samples kept** (decided 2026-12-08). The site shows live testnet markets: a live market page and a live section on `/markets`, read in the browser from the public API. The six sample markets stay as labelled examples. When the API cannot be reached, the live parts say so and the rest of the page works.
2. **OQ10 becomes (b)** (decided 2026-12-08). A read-only route `GET /v1/markets/:id/freshness` and a batched form for the list. The server computes it with the same `computeFreshness` and the same note parsing as `@blink/client`, and a parity test pins route and client to the same output on the same data. **OQ2 stays (a)**: the route parses notes only to report them, labelled as reported; submission never checks a note.
3. **This session implements it** (decided 2026-12-08): implementer and reviewer agents, one pull request per task into `main`. A teammate deploys the operational part on the API host. Section 6 is their exact, secret-free checklist.

Decided by the user on 2026-12-09: OQ16 to OQ19, all (a); OQ18 (b) is planned as a later stage (see section 3).

The earlier plan's OQ9 and OQ10 get a dated "revised 2026-12-08" note in Task 10; their history is not rewritten.

## Scope

**In scope**
- A freshness route and a batch route in the API (`apps/api`, `packages/application`, `packages/ports`, `packages/adapters`, `packages/schemas`).
- CORS for the public read routes.
- Client methods for the two routes, and the docs that list them.
- In `apps/web`: a small fetch-based reader, a live market page, a live section on `/markets`, and a view type shared by sample and live data.
- Docs and the operations checklist.

**Out of scope**
- Issue #33 section 3: the platform fetcher gaps, the content-store suggestion link, kept settlement intents.
- Any contract change, any change to the signed `Forecast` type, any migration.
- Wallet code, signing, trading or any write in `apps/web` (`tests/web-no-wallet.test.ts` keeps forbidding it).
- Checking notes when a forecast is submitted (OQ2 stays (a)).
- Showing forecaster free text, snapshot hashes or per-forecaster moves on live pages (OQ18 (b)). The user asked for this as a later stage; it needs its own plan and is not part of this one.
- Reordering `/v1/markets` (OQ19 (b)), polling, a service worker, server-side rendering of live data.
- Deploying anything. The only deployment this plan starts is the Pages deploy that a green push to `main` already triggers; the API deploy is the teammate's step (section 6).

## Global constraints

- **No contract change, no migration.** The new queries read `forecasts.windows`, `forecasts.submissions` and `content.objects`, which the runtime login of the API already reads for existing routes (`packages/adapters/src/forecast-store.ts:99-126`, `packages/adapters/src/content-store.ts:71-80`). `pnpm test:postgres` runs as that login and proves it.
- **One definition of freshness.** The route and `@blink/client` call the same `summarizeWindow`, `computeFreshness` and `parseForecastNote` from `@blink/schemas` (`packages/schemas/src/forecast-note.ts:143,254,354`). Neither side re-implements a reducer.
- **A note is a claim.** Every place that shows one says "reported". Submission never reads a note.
- **The web app stays free of wallet and chain libraries.** `@blink/client` depends on viem (`packages/client/package.json:12`) and `tests/web-no-wallet.test.ts:6-10` forbids viem in `apps/web`, so the browser reader imports only `@blink/schemas`.
- **Untrusted text.** A note's URLs and a market spec's text are written by outsiders. The site shows them as plain text (React escapes them), never as links, never as HTML.
- **Tracked files describe no machine or account.** Verification limits are facts ("not run locally; CI ran it").
- **Internal docs are English.** Quoted user words keep their language with a gloss.
- **Commits are made by the controller**, with its own identity, one pull request per task, and never rewrite pushed history (`AGENTS.md`).

## Review focus

1. **Parity.** Route and client agree on the same data (Tasks 2, 3).
2. **Bounded work.** No request can make the server read more than the limits of section 2.4 (Task 2).
3. **CORS is exact.** No wildcard, no credentials, headers also on 429, 404 and 400 responses, and no CORS on non-public routes (Task 4).
4. **The static export works.** The live page is a pre-built shell that reads `?id=` in the browser (Task 8).
5. **Samples are untouched.** Existing sample tests pass without edits to what they assert (Task 6).
6. **Copy.** No status words, no invitations, "reported" wherever a note is the source (section 2.11).
7. **No network in tests.** Browser specs stub the API; nothing reaches the real host.

---

## 1. What exists today

All line numbers are from `origin/main` at commit `53c0954`.

**Website**
- The site is a static export: `apps/web/next.config.ts:6,13` sets `output: "export"` and `trailingSlash: true` when `BLINK_PAGES=1`; there is no base path. `apps/web/package.json:10` (`build:pages`) sets the site URL to `https://blinkmarket.xyz`.
- "No live API calls" is prose only: `docs/M4_WEB_SHOWCASE_DELIVERY.md:7,20,130`, `docs/D1_EVENT_DRIVEN_FORECASTING.md:5,70,185`, `docs/ARCHITECTURE_GUIDE.md:46`. No test forbids `fetch` in `apps/web`.
- The market page `apps/web/app/markets/[id]/page.tsx:25-29` has `dynamicParams = false` and `generateStaticParams` over `sampleMarkets`, so an unknown id is a 404 at build time; `:61` reads `findMarket(id)`; `:67` calls `sampleFreshness`. The copy "Sample data", "(sample snapshot)" and "Sample reasoning" is fixed in the page (`:53,86,146`).
- The list `apps/web/app/markets/page.tsx:33` renders `<MarketLedger markets={sampleMarkets}/>` and `:25` says "these pages use static samples, not API data".
- The view components are tied to the sample types: `EvidenceChanges.tsx:20` takes `ForecastWindow[]`, `ForecastChart.tsx:14` takes `readonly ForecastWindow[]` and is a client component (`:1`), `MarketLedger.tsx:6` takes `SampleMarket[]`. `FreshnessLine.tsx:27` takes a `FreshnessView` directly and is already source-independent. `sample-markets.ts:7-62` defines `EvidenceChange`, `ForecastWindow` and `SampleMarket`; `sample-freshness.ts` maps samples to `WindowSummary[]` and calls `computeFreshness`.
- Guards: `tests/web-sample-markets.test.ts:231-236` forbids `@blink/schemas` and `zod` imports in `sample-markets.ts` and `ForecastChart.tsx`. `tests/web-claims.test.ts:76-96` and `tests/showcase-claims.ts:5-31` scan `apps/web/app`, `apps/web/components` and three content files for status words and invitations. `scripts/check-pages-export.mjs:12-40` lists key files and checks internal links; it never looks at API calls. Playwright runs `next build` and `next start` (`tests/browser/playwright.config.ts`), or the export when `PW_BASE_URL` is set.
- `.github/workflows/pages.yml` deploys only after a green push run on `main` and only when a site input changed (`scripts/site-inputs.mjs:9-23`: `apps/web/`, `packages/schemas/`, the toolchain pins). `packages/client/` and `apps/api/` are not site inputs.

**Client**
- `getMarketFreshness(client, marketId, options)` (`packages/client/src/freshness.ts:122-234`) reads `getDeployment`, pages `listForecastWindows` and `getConsensus`, lists answers per closed window, fetches up to 20 notes per window (8 at a time) and returns `computeFreshness(...)` plus the per-window summaries. A 404 or a hash mismatch is "no note"; any other content failure throws (`:103-106,166-172`). Cold, with 30 windows and 5 forecasters it makes about 183 requests, about 633 at the cap (`docs/D1_EVENT_DRIVEN_FORECASTING.md:106`).
- The public read limit is a token bucket per client IP with capacity 60 and refill 1 per second (`apps/api/src/main.ts:187`; `apps/api/src/server.ts:134-162`), so one cold read of one market nearly spends the whole allowance.

**API**
- No CORS handling exists anywhere in `apps`, `packages`, `scripts` or `infra`. Headers are set in `apps/api/src/server.ts` (`:166-176` for content, `:309-310` default `Cache-Control: no-store` then the service's own headers).
- Rate limiting is a hook over every GET contract whose `access` starts with `public` (`server.ts:137-162`), so a new public GET route is limited automatically, and an `OPTIONS` request is not (`:146-148`).
- A service owns contract paths (`server.ts:100-111` throws on an unknown or duplicate owner). Forecast paths are `forecastPaths` (`packages/application/src/forecasts.ts:37-46`), the dispatch is the switch at `:456-471`, and `getConsensus` (`:354-397`) already computes a credit-weighted consensus per closed window. `createForecastService` (`:77-92`) takes no content store; `apps/api/src/main.ts:132-136,161-172` already holds `contentStore` and mounts the service.
- Contracts live in `packages/schemas/src/http.ts` (`operation(...)` at `:211-247`; a path starting `/v1/markets/:id` gets the `deploymentId` query by default, `:240-245`; the forecast routes at `:381-420`). The static route list at `apps/api/src/routes.ts` and the generated OpenAPI (`generateOpenApi`, `http.ts:528`) feed `/architecture`, `/openapi.json` and the docs index (`apps/web/lib/docs/registry.ts:37`).
- Stores: `ForecastStore` (`packages/ports/src/forecasts.ts:70-132`) has `windows` (oldest first, forward cursor), `submissions`, `answers`, `creditStats`; submissions carry `contentHash` and `receivedAt`. `ContentStore` (`packages/ports/src/content.ts`) has only `put` and `get(hash)`, and `get` reads the whole object, up to 1 MiB.
- Only the client, the reference agents and `sample-freshness.ts` parse notes today; a search of the repository finds no platform-side parsing (`parseForecastNote`, `noteBelongsTo` and `summarizeWindow` are used by `packages/client/src/freshness.ts`, the reference agents and `apps/web/content/sample-freshness.ts` only).

**Pins to know** (all must be kept passing or updated on purpose): `tests/market-read.test.ts:315-321` (exactly 10 read contracts; the filter would match `/v1/markets/:id/freshness`), `tests/agent-docs-coverage.test.ts:299-302` and `client.md:59` (client method count 36), `tests/agent-docs-coverage.test.ts:123-153` (docs cite real routes), `tests/api-route-services.test.ts:493-524` (public read limit), `tests/web-openapi-index.test.ts`, `tests/web-docs-lib.test.ts`, `tests/browser/market-detail.spec.ts`, `tests/browser/routes.spec.ts:4,8-25`.

---

## 2. Design

### 2.1 Request flow

```
browser at https://blinkmarket.xyz/markets/live/?id=7
  |  fetch (GET, no custom header, credentials omitted)  -> no preflight
  v
Cloudflare (proxied, no cache rule for /v1/*) -> Caddy -> API
  |   onRequest hooks, in this order:
  |     1. CORS      sets Access-Control-Allow-Origin only for an allowed Origin; Vary: Origin always
  |     2. rate limit one token per client IP; a 429 still carries the CORS headers from step 1
  v
forecast service: GET /v1/markets/7/freshness
  |  response cache (30 s, bounded, one computation at a time per key)
  |  -> latest closed windows        (1 query)
  |  -> answers of those windows     (1 query, counts + first 20 content hashes per deadline)
  |  -> consensus per window         (2 queries per window, cached forever once closed)
  |  -> notes by hash                (content store; bytes cached by hash, a missing note for 60 s)
  |  -> parseForecastNote / noteBelongsTo / summarizeWindow / computeFreshness   (shared with the client)
  |  -> capWindowEvidence             (at most 5 evidence entries per window in the response)
  v
200 JSON, Cache-Control: public, max-age=60  -> browser validates it with @blink/schemas and draws it
```

### 2.2 The freshness route

**Path and query.** `GET /v1/markets/:id/freshness?windows=N`.
- `windows`: integer 1 to 60, default 30. It is the number of latest closed windows in the answer (windows that share a `scheduledAt` count as one, as in the client). The server always computes the latest 60 and cuts the answer from that: the summaries of the latest `windows` deadlines, and `computeFreshness` over only those. This equals the client with the same `windows` (the reducer sees the same windows and the same `asOf`), and it means `windows` never creates a new cache key or new work.
- There is no `asOf` and no `notesPerWindow` query. `asOf` is the database clock (`store.now()`), returned in the response; a caller-chosen `asOf` would only widen the cache key space. Notes per deadline are fixed at 20, the client's default (`DEFAULT_NOTES_PER_WINDOW`, `freshness.ts:76`).
- Access `public`. The contract overrides the default `deploymentQuery` (`http.ts:240-245`) with its own query, as the forecast routes do.

**Response** (new file `packages/schemas/src/freshness.ts`, exported from `packages/schemas/src/index.ts`, so the web build can read it; its `.ts` path is what `exports` references):
- `FreshnessWindow = WindowSummary.extend({ consensusBps, evidenceOmitted })`. `WindowSummary` (`forecast-note.ts:238-246`) already has the answer counts, the evidence changes and `firstChecked`. `consensusBps` is the credit-weighted consensus of that window (integer 1 to 9999) or `null` when it has no answers. `evidenceOmitted` is a count (integer, 0 or more).
- **Decision: the response carries a bounded part of each window's evidence.** `summarizeWindow` merges the changed sources of up to 20 notes of up to 20 items each (`FORECAST_NOTE_MAX_EVIDENCE`, `forecast-note.ts:14`), so one window can hold 400 entries, each with a url of up to 2,048 characters (`:16`): about 800 KiB for one window and about 48 MB for 60, which would also exceed the browser reader's 1 MiB cap. So `capWindowEvidence(window)` (new, in `packages/schemas/src/freshness.ts`) keeps the newest entries of `evidence` (it is already newest first) while there are at most 5 of them and their urls, each measured as the UTF-8 length of `JSON.stringify(url)` (so the quotes and every escape count, as they do on the wire), total at most 8,192 bytes, and sets `evidenceOmitted` to the number it dropped. The first (newest) entry is always kept, even when its own url is over the cap: one url of 2,048 code points escapes to at most 2,048 x 6 + 2 = 12,290 bytes (a lone surrogate or a control character becomes a 6-byte `\uXXXX` escape; a `"` is 2 bytes; a 4-byte character is 4), so the evidence of one window is at most 12,290 bytes, the first entry alone, or at most 8,192 bytes when the first entry is smaller and others follow. The cap is applied right after `summarizeWindow`, before a summary is cached. It does not change the level: `computeFreshness` only reads the largest `observedAt` of the evidence, which belongs to the first (kept) entry, so `evidenceChangedAt` is the same with or without the cap (a test pins this).
- `MarketFreshness = FreshnessView.extend({ marketId, windows: FreshnessWindow[] })`, windows oldest first.
- **Decision: the response carries the per-window consensus.** The live chart needs one number per window, and `GET /v1/markets/:id/consensus` pages from the oldest window forward (`forecasts.ts:354-397`), so a market with more than 100 windows would cost the page several extra calls and could disagree with the freshness windows. The server already computes the consensus per window, so it returns it with the same windows it reduced. When a daily and a pre-close window share one deadline (they count as one window), `consensusBps` is the later window's (the pre-close one). The reader needs no other forecast call.
- What the response does not carry: forecaster addresses, free text, snapshot hashes, per-forecaster moves. `EvidenceChange` has only `url`, `since`, `observedAt` and `witnesses` (`forecast-note.ts:216-225`). This keeps agent-written text off the site (OQ18).

**Errors.** Unknown market: 404 `NOT_FOUND` (checked with `reader.market(id)`, already a dependency of the service, `forecasts.ts:77-92`). A content read that fails for any reason except "not found" or "too large": 503 `CONTENT_UNAVAILABLE`, the same code the content route uses, which is `retryable: false` (`packages/application/src/content.ts:107`), so the response tells the caller not to retry blindly; nothing partial is cached, so the next request recomputes. This mirrors the client, which throws on a non-404 content failure (`freshness.ts:166-172`).

**Which service owns it.** The forecast service: it reads the forecast tables and already computes the consensus. Both new paths are added to `forecastPaths` and to the switch.

**The content dependency.** `createForecastService` gains `content: Pick<ContentStore, "getUpTo">`, required. `getUpTo(hash, maxBytes)` is a new port method, with the PostgreSQL adapter reading the row first: `null` for an unknown hash, `{ object, bytes: null }` when `object.size > maxBytes` (the bytes are not read), otherwise `{ object, bytes }` verified against the hash as `get` does. The reader passes `FORECAST_NOTE_MAX_BYTES` (65,536). This keeps a 1 MiB object that a forecaster signs a hash for from being read at all, and it is parity-safe: the client reads the bytes and `parseForecastNote` answers `TOO_LARGE` (`forecast-note.ts:144`), which is "no note" too. Three callers build the service and change: `apps/api/src/main.ts:161`, `scripts/alpha/platform.ts:647`, `tests/helpers/forecast-fixture.ts:165`.

**New store methods** (`packages/ports/src/forecasts.ts`, adapter `packages/adapters/src/forecast-store.ts`):
- `latestClosedWindows(marketId, limit)`: the newest `limit` windows with `deadline <= blink.now()`, newest first, one query ordered by `scheduled_at DESC, horizon_type DESC`. The reader asks for `2 * k` rows, where `k` is the number of deadlines it computes (60 for the single route, 4 or 10 for the batch; a deadline holds at most two windows: daily and pre-close), and groups them by `scheduledAt`. This replaces the client's "read every page from the start" (`freshness.ts:137-140`), which costs one request per 100 windows.
- `closedAnswerRows(groups, notesPerDeadline)`: `groups` are the deadlines, each a list of window ids in the order the client reads them (`listForecastWindows` order: `scheduledAt`, then horizon). For each **deadline** (not each window), the count of standing answers (not withdrawn) with no content (`NO_CONTENT_HASH`), the count with content, and the first `notesPerDeadline` standing answers with content as `{ forecaster, contentHash, receivedAt, horizon }`, pooled across the deadline's windows: first the answers of the first window in submission-id order, then those of the second. This is the client's rule exactly: it pools the answers of the windows that share a `scheduledAt` and fetches the first N with content across the pool (`freshness.ts:197-205`). A per-window cap would read up to 2 x N notes for one deadline and report fewer `unfetched`, so route and client would disagree. One query for all deadlines.

**Consensus.** Extract the per-window body of `getConsensus` (`forecasts.ts:366-393`) into one helper used by both routes; `tests/forecasts.test.ts` pins its behaviour.

**Reducer reuse.** New file `packages/application/src/freshness.ts` exports `createFreshnessReader`. For each deadline it builds `WindowAnswer[]` exactly as the client does (`freshness.ts:206-225`): an answer with `NO_CONTENT_HASH` is `none`, the first 20 with content across the deadline's pooled windows are fetched, the rest are `unfetched`; a fetched note counts only if `parseForecastNote` accepts it and `noteBelongsTo` accepts it for `{ marketId, markets: deployment.markets, forecaster, horizon, scheduledAt }`. Then `summarizeWindow` per deadline, `capWindowEvidence`, and `computeFreshness(summaries, asOf)` over the latest `windows` deadlines.

### 2.3 The batch route

**Path.** `GET /v1/markets/freshness?ids=1,2,3&windows=N`. A static segment beats the `:id` segment in the router, and market ids are numbers, so there is no clash. It does not start with `/v1/markets/:id`, so it gets no default `deploymentQuery`.

**Limits.** `ids`: 1 to 20 distinct positive integers (a duplicate or a 21st id is 400 `INVALID_REQUEST`). `windows`: 4 or 10, default 4 (any other value is 400 `INVALID_REQUEST`; two values keep the cache key space at two per market). Notes per deadline are fixed at 5, pooled across a deadline's windows as in section 2.2; the response states the rest in each item's `latestWindow.unfetched`; the list needs the level and the latest window's counts, not every note. Four windows are the least that can show every level: `computeFreshness` (`forecast-note.ts:354-385`) counts `windowsBehind` only over the windows passed in, and STALE needs `windowsBehind >= FRESHNESS_STALE_WINDOWS` (3, `forecast-note.ts:320`), so a market whose last answer is in the oldest of 4 windows reads STALE (3 behind), while with 3 windows STALE could never appear. A market with no answer in the windows read reports `NONE` with `windowsBehind` equal to the windows read; the page words this as "no answers in the latest windows" (a market that has been silent for longer than the windows read also reads `NONE` here; the single route, with up to 60 windows, tells them apart).

**Response.** `{ items: [...] }` in request order. Each item is either `{ marketId, freshness: FreshnessView, consensusBps }` (`consensusBps`: the latest closed window that has an answer, within the windows read, else `null`) or `{ marketId, error: "NOT_FOUND" | "UNAVAILABLE" }`. An item carries no `windows` array, so no evidence. One market that cannot be computed (unknown, or a content read failure) never fails the call or hides the others. A response that holds an `UNAVAILABLE` item is sent with `Cache-Control: no-store` and is not cached.

**Parity.** For each item, `freshness` equals `getMarketFreshness(client, id, { windows, notesPerWindow: 5, asOf })` without its `windows` array, with `asOf` taken from the response. Notes per deadline are pooled in both (section 2.2), so the two agree when a deadline holds a daily and a pre-close window. The one place they may differ is the per-computation note-byte budget of section 2.4: above it (16 MiB of notes for the single route, 8 MiB for a batch call) the server reports more `unfetched` than the client, because the client has no such budget. The parity fixtures stay under the budget, and a test pins the behaviour above it.

### 2.4 Bounds, cost, cache and rate limit

**Bounds per request**

| Bound | Single route | Batch route |
| --- | --- | --- |
| Markets | 1 | 20 |
| `windows` accepted | 1 to 60 (default 30) | 4 or 10 (default 4) |
| Deadlines computed | always 60 (a smaller `windows` is a cut of this) | the `windows` asked for (4 or 10) |
| Notes read per deadline | 20 (pooled across the deadline's windows) | 5 (pooled) |
| Note size | 64 KiB (`getUpTo`), larger counts as no note | same |
| Notes read, worst case | 60 x 20 = 1,200 | 20 x 10 x 5 = 1,000 (default: 20 x 4 x 5 = 400) |
| Largest read, worst case | 1,200 x 64 KiB = 75 MiB, cut to the budget of 16 MiB | 1,000 x 64 KiB = 62.5 MiB (default: 25 MiB), cut to the budget of 8 MiB |
| Evidence per window in the response | at most 5 entries and 8,192 bytes of escaped url text (the first entry always kept), the rest as `evidenceOmitted` | none (no `windows` array) |
| Response size, worst case | about 780 KB (arithmetic below) | about 10 KB |

The worst case needs 20 answers in every deadline, each with a note close to 64 KiB; real notes are a few KiB. Notes are read 8 at a time (the client's `NOTE_CONCURRENCY`).

**Response size, worst case.** The cap of section 2.2 bounds the evidence of one window to 12,290 bytes of escaped url text (a single first url of 2,048 code points that each escape to 6 bytes, plus the quotes) plus 5 x about 70 bytes of keys and numbers; the other fields of a window (`scheduledAt`, five counts, `firstChecked`, `consensusBps`, `evidenceOmitted`, the `evidence` key) add about 250 bytes. So one window is at most about 12.9 KB (about 13 KB), and 60 windows are 60 x 12.9 KB = about 774 KB (about 780 KB, 760 KiB), plus about 0.5 KB for the market id and the `FreshnessView` fields: about 780 KB in all, under the reader's 1 MiB (1,048,576 bytes) cap with about 270 KB to spare. Without the cap it would be 60 x 400 x about 2.1 KB = about 48 MB. The batch item is a market id (at most 78 digits) and a `FreshnessView`, about 450 bytes, so 20 items are about 9 KB. Task 1 pins both figures with fixtures (a window of 400 distinct 2,048-character urls made of `"`, lone surrogates and 4-byte characters, 60 windows of them, serialised below 1 MiB).

**Worked number, one market, cold.** 5 forecasters, every answer with a note, 60 deadlines computed. Queries: 1 (clock) + 1 (market) + 1 (latest windows) + 1 (answer rows) + 60 x 2 (consensus: answers and credit) = 124. Notes: 300 row lookups and 300 file reads of a few KiB, about 1 MiB. That is about 724 database and file operations inside one server request (a client call with 30 windows would be about 364: 64 queries, 150 lookups, 150 file reads), against about 633 HTTP requests from the browser at the client's cap (about 183 at 30 windows), and one token of the public read limit instead of 60. The adversarial single-route worst case, 20 notes in each of 60 deadlines, is 124 + 1,200 + 1,200 = about 2,524 operations.

**Worked number, batch, cold.** Per market: 1 (market) + 1 (latest windows) + 1 (answer rows) + 2 per window. At the default 4 windows: 20 markets x 11 queries + 1 (clock) = 221, plus 400 lookups and 400 file reads = about 1,021 operations. At 10 windows: 20 x 23 + 1 = 461 queries, plus 1,000 lookups and 1,000 file reads = about 2,461 operations.

**Worked number, warm.** Closed windows never change: a window's answers cannot be added or withdrawn after its deadline (admission and withdrawal both stop at the deadline), and its consensus weights are frozen at the deadline (`forecasts.ts:366-374`). So the per-window consensus and the answer rows are cached by deadline for good (until evicted), and note bytes by hash (a note never changes). A note that was not found may be uploaded late, so it is remembered as missing for 60 seconds only. A repeat computation inside that minute costs 3 queries (clock, market, latest windows) and no note lookup; after it, one row lookup (no file read) for each answer in the first 20 per deadline that still has no note: 300 in the 5-forecaster example, at most 1,200.

**Caches** (all in process, in `createFreshnessReader`, with an injectable clock for tests; every one has a bound and evicts the least recently used entry)
- **Cache keys.** The single route keys its response by `marketId` only (`windows` is a cut of the 60 computed deadlines, so it adds no key). The batch keys by `marketId` and `windows` (two values). So there are at most 3 response entries per market, and a caller cannot make more by changing a query value. An unknown id costs one query (the market lookup, as `GET /v1/markets/:id` does), is never cached and creates no entry.
- **Response cache:** 30 seconds per key. At most 1,000 entries and 16 MiB of serialised body, least recently used out. Concurrent identical requests share one computation. Errors are not cached.
- **Window cache:** consensus and answer rows by deadline (the ordered window ids), bounded at 5,000 deadlines (about 20 MiB at the largest rows). Answer rows are stored with the first 20 content hashes; the batch uses the first 5 of them and the same counts, so the two routes share these entries.
- **Note cache:** bytes by hash, only for notes that were found, bounded by total size (32 MiB). It is a convenience, not the bound on work: a computation that reads more than 32 MiB in a fixed order makes least-recently-used eviction thrash, so the bound on note reads is the budget below. An object over the size limit is kept as a small "too large" marker (the size of a stored object never changes).
- **Missing-note cache:** hashes whose lookup found no object, 60 seconds each, at most 10,000 hashes (under 1 MB). This stops one popular missing hash from costing a lookup per request and per window, and bounds the repeat cost above. The price is that a note uploaded late can show up 60 seconds later than it could without the cache.
- **Note-byte budget per computation:** a computation counts the size of every note it uses (from the cache or the store) and stops reading once the total reaches 16 MiB for the single route or 8 MiB for one batch call; the answers it has not reached count as `unfetched`. The count does not depend on what the caches hold, so the result is the same cold or warm. A request therefore reads at most 16 MiB of notes (single) or 8 MiB (batch call), however the caches behave.
- **Cold-computation limit:** at most 2 cold computations (a response-cache miss that has to read the database or the content store) run at once in the whole process. Others wait in a bounded queue (8 waiting); a request that finds the queue full, or waits more than 5 seconds, gets 503 `CONTENT_UNAVAILABLE` with `retryable: true` and `Retry-After: 1`, and caches nothing. Warm requests and requests that share a running computation do not wait.
- A restart empties them; nothing else depends on them. Memory for all caches: about 70 MiB at the bounds.

**Worst-case work.** Per request (cold): single about 724 operations, adversarially about 2,524; batch about 1,021 at the default and about 2,461 at 10 windows. Repeats of the same market are served from the caches, so the work of the whole system is bounded per request, not by hoping each note is read once: every cold computation reads at most 16 MiB of notes (single) or 8 MiB (batch call), at most 2 cold computations run at once, and the rest queue or get 503 (the adversarial single read of about 75 MiB is cut to 16 MiB, the remaining answers reported `unfetched`). While the notes of the markets read fit the note cache (32 MiB) and the window cache holds, repeats are served from the caches. What a caller can add by choosing keys is bounded by the number of markets, because the key space is the market ids that exist (3 per market). Cycling through more markets than the window cache holds (5,000 deadlines, so over 83 markets with 60 deadlines each) would make it evict and recompute; that needs the testnet to have grown that far, and the rate limit below still holds it to 1 request per second per IP after the burst.

**`Cache-Control: public, max-age=60`** on a 200 of both routes, set through the service response `headers` (they override the default `no-store`, `server.ts:309-310`), the same way `/v1/metrics` does (`evaluation.ts:122`). A 4xx or 5xx keeps `no-store`. The worst staleness a visitor sees is 60 s (browser) + 30 s (server) = 90 s for what exists; a note uploaded after its first lookup can take up to 60 s (missing-note cache) more, 150 s in all, against windows that close once a day.

**Rate limit.** Both routes are public GETs, so `limitedUrls` (`server.ts:137-141`) includes them with no change: each request, cached or not, takes one token per client IP (the hook runs before the handler). One market page load costs 2 tokens (the market and its freshness); the list costs 2 (the markets page and the batch). With capacity 60 and refill 1 per second that is 30 page loads in a burst. The browser reader treats a 429 as "busy" and shows the `Retry-After` seconds; it does not retry by itself.

### 2.5 CORS

**What and where.** New module `apps/api/src/cors.ts`, wired in `buildApi` (`apps/api/src/server.ts`) as an `onRequest` hook registered before the rate-limit hook, so a 429 still carries the headers. It applies to its own route set, built in `cors.ts` with the same filter the rate limiter starts from: GET contracts whose `access` starts with `public` (this includes `/v1/deployment`, `/v1/markets`, `/v1/markets/:id`, the forecast reads, `/v1/content/:hash` and the two new routes), plus HEAD for each. It does not reuse the rate limiter's set, which also adds `/v1/health` and `/health/ready` (`server.ts:137-143`). No other route gets a CORS header: not a POST, not an `admin`, `forecast:write` or other keyed route, not `/v1/health` or `/health/ready`.

**Headers.**
- On a request from an allowed origin: `Access-Control-Allow-Origin` is that exact origin (never `*`), and `Access-Control-Expose-Headers: Retry-After` (so the page can read a 429's wait).
- `Vary: Origin` on every response of a CORS-eligible route, whether the `Origin` header is absent, allowed or not allowed, so a shared cache cannot hand one origin's answer to another.
- Never `Access-Control-Allow-Credentials`. The site holds no key and the reader sends no cookie or `Authorization`.
- A request from an origin that is not in the list, or with no `Origin`, gets no `Access-Control-Allow-Origin` and is served as before (non-browser clients are unaffected).

**Origin list.** `API_CORS_ORIGINS` (new, optional): comma-separated exact origins. The default is `https://blinkmarket.xyz`. An empty value turns CORS off. Each entry must equal `new URL(entry).origin` and be `https:` or `http:` on a loopback host; `*`, a path, a trailing slash, a wildcard host or a duplicate is refused at start with `INVALID_API_CORS_ORIGINS`, as `parseSpecPublicOrigin` does (`apps/api/src/config.ts:36-54`). `buildApi` enables CORS only when given origins, so existing tests are unaffected; the production default lives in `apiConfig`.

**Preflight.** A browser sends a preflight `OPTIONS` request only when the request has a header outside the safe list (for example `Authorization`, or a custom `X-` header). The reader sends none, so keyless GETs need no preflight. If one arrives anyway, the API answers it so a browser gets a clear refusal rather than a timeout: for each CORS-eligible path an `OPTIONS` route (registered in the contract loop, `server.ts:273`, so it has a route and is not rate limited) answers `204` with `Access-Control-Allow-Origin` (allowed origin only), `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Max-Age: 600` and `Vary: Origin`, and **no** `Access-Control-Allow-Headers`. A browser that asked for a custom header therefore refuses to send the real request, which is the intended outcome: the public site never sends a key.

**Content routes and the sandbox.** `/v1/content/:hash` and the spec bytes keep their `nosniff` and `sandbox` headers (`server.ts:166-176`); CORS only lets an allowed origin read them with `fetch`.

### 2.6 Client methods

`BlinkClient` gains two methods in `packages/client/src/index.ts`, both through `call("GET", ...)` so the response is parsed with the contract (`:140-165`):
- `getFreshness({ marketId }, { windows? })` for `GET /v1/markets/{id}/freshness`.
- `getFreshnessBatch(marketIds, { windows? })` for `GET /v1/markets/freshness`.

The method count goes from 36 to 38 (`client.md:59`, `tests/agent-docs-coverage.test.ts:299-302`). `getMarketFreshness` (the composition over the existing routes) stays, as the reference that a reader can run without trusting the server's reducer, and its docs say so. The browser does not use `@blink/client`.

### 2.7 The browser reader in `apps/web`

New files under `apps/web/lib/api/` (not scanned by the copy tests, so it carries no visible copy; error kinds are codes, and the components map them to words):
- `config.ts`: `API_BASE` from the build-time variable `NEXT_PUBLIC_BLINK_API_URL`, default `https://api.blinkmarket.xyz`. It must be an origin with `https:` (or `http:` on a loopback host); anything else throws at import time. Next inlines it at build, so a different API needs a site rebuild; `pnpm build:pages` sets nothing and gets the default.
- `reader.ts`: `readJson(path, schema)` and four functions: `listMarkets`, `getMarket`, `getFreshness`, `getFreshnessBatch`. Each validates the body with the matching `@blink/schemas` schema (`MarketsPage`, `MarketDetail`, `MarketFreshness`, `MarketFreshnessBatch`). The request is a GET with no custom header (`credentials: "omit"`, `redirect: "error"`, default cache mode, so the 60-second `max-age` is honoured). A timeout of 10 s through `AbortController`; a body larger than 1 MiB is refused before parsing.
- Errors are one class with a `kind`: `UNREACHABLE` (network failure, timeout or a CORS refusal: the browser reports all three alike), `RATE_LIMITED` (429, with `retryAfterSeconds` from `Retry-After`), `NOT_FOUND` (404), `SERVER` (5xx), `INVALID` (a body that fails the schema). No retry loop; the page offers "Try again".
- Ids are checked (`/^[1-9][0-9]{0,77}$/`, the positive uint256 the contracts use) before any request, and the path is built with `encodeURIComponent`.
- Zod and the schemas enter the client bundle through this reader. `tests/web-sample-markets.test.ts:231-236` keeps them out of `sample-markets.ts` and `ForecastChart.tsx`; the reader is imported only by the live components. Task 7 records the first-load size of `/markets/live/` in its pull request; if it is large, adding `"sideEffects": false` to `packages/schemas/package.json` is a separate, reviewed change (risk R3).

### 2.8 The live market page

**Route shape: `/markets/live/?id=N`.** The static export cannot pre-build ids it does not know: `[id]/page.tsx:25-29` sets `dynamicParams = false` and `generateStaticParams` lists only the samples, and market ids appear on chain after the site is built. Alternatives and why not:
- A catch-all fallback served from `404.html` makes every live market a "404" response for crawlers and breaks the export check.
- A hash route (`#7`) is not sent to the server and breaks the Next `<Link>` model.
- A server (Next without export) is excluded by issue #33 ("browser-side reads").
`app/markets/live/page.tsx` is an ordinary pre-built page; it coexists with `[id]` because a static segment wins, and Task 6 pins that no sample id is `live`. The page exports metadata with `robots: { index: false }` (its static HTML has no market content) and is left out of `sitemap.ts`. With `trailingSlash: true` the page is `markets/live/index.html`; links always carry the slash (`/markets/live/?id=7`), and the Pages redirect from the no-slash form is not relied on. `scripts/check-pages-export.mjs` gains `markets/live/index.html` in its key files.

**Rendering.** `app/markets/live/page.tsx` (server) renders `<Suspense fallback>` around `components/markets/LiveMarket.tsx` (`"use client"`), because a static export requires `useSearchParams()` inside a Suspense boundary. `LiveMarket` reads `id`, validates it, then calls `getMarket(id)` and `getFreshness(id)` in parallel. States: `loading`, `ready`, `notFound` (unknown market or invalid id: "No testnet market with this id", a link to `/markets/`), `unreachable` / `rateLimited` / `server` / `invalid` (a one-line message and a "Try again" button; the page's header and the rest of the site still render). The shell is pre-built, so a visitor without JavaScript sees the heading and a line that the data needs scripting.

**Content.** Title and question from the market spec (`spec.ok`), else "Market N" with the reason code (a market never disappears because its spec is unreadable, `http.ts:284-289`); state and the close, proposal and hard deadlines from `ProtocolMarket`; the consensus card with the latest window's consensus (or "No answers yet") and `FreshnessLine`; the chart; "What changed"; "How it resolves" from the spec's `resolution` and `sources`. A line says where the data came from: "Read from the public API at <asOf, UTC>. Base Sepolia testnet · Test assets have no value." Not shown on live pages: "Last fill" (no such value in the API; `lastFill` is `null` for every live window and the column and legend entry are hidden when no window has one), per-forecaster reasoning, snapshots, links from agent-supplied URLs.

### 2.9 The live section on `/markets`

`components/markets/LiveMarkets.tsx` (`"use client"`) renders above the samples. Source: `GET /v1/markets?limit=100` (the existing route, `http.ts:284`), shown newest first (the route is oldest first by id, so this is the reverse of one page; see OQ19 (a) for more than 100 markets). Freshness: one `getFreshnessBatch` call for the open markets among the 20 newest (`state` OPEN), using the default 4 windows; markets beyond the first 20 show no freshness. A row shows the title, the mode tag (`replay` true is REPLAY, else LIVE), the state, the latest consensus and a small freshness word with "reported" where a note is the source, and links to `/markets/live/?id=N`. States: `loading`; `empty` ("No testnet markets yet."); `unreachable` and the other error kinds as in 2.8, with the samples below unaffected; a batch item with `error` shows the row without freshness. The page heading becomes "Markets", with two sections, "Testnet markets" and "Sample markets". The sample ledger keeps its notice and its copy, except line 25, which no longer claims that the whole page is static.

### 2.10 One view type for samples and live data

New `apps/web/content/market-view.ts`, with no import of `@blink/schemas` or `zod` (the chart's module graph must stay free of them). It holds:
- `ChangeView { source, since, observedAt, witnesses?, summary?, moves?, snapshot? }`: the optional fields exist for samples; a live change leaves them undefined and the component shows no line for an absent field (an absent snapshot is "not shown", never "not available").
- `WindowView { key, date, consensus: number | null, lastFill: number | null, forecasters, analysed, carried, noNote?, unfetched?, changes: readonly ChangeView[], changesOmitted?: number, firstChecked }`. `changesOmitted` is the response's `evidenceOmitted` (live windows only; the page shows "N more changed sources (reported)" when it is above 0). `key` is unique per window (the unix `scheduledAt`; a sample uses its date), because a daily and a pre-close window can share a date. `consensus` may be `null` (a window with no answers): the chart leaves a gap, as it already does for `lastFill` (`ForecastChart.tsx` `path()`).
- The helpers the chart uses (`yAxisBounds`, `chartAriaLabel`, `consensusForecast`) move here and are re-exported by `sample-markets.ts`, so existing imports and tests keep working.

`ForecastWindow` in `sample-markets.ts` becomes an alias of `WindowView`; the samples are unchanged data. `EvidenceChanges`, `ForecastChart` and (for the list) `MarketLedger`'s row mapping take view types. `ForecastChart` gains a `sample?: boolean` prop (default false) that controls the "(sample data)" wording in its lede; the sample page passes `sample`. `FreshnessLine` already takes a `FreshnessView`; it gains an "N answers without a readable note" span that renders only when `latestWindow.noNote + unfetched > 0` (never for samples). A small mapper `apps/web/lib/api/to-view.ts` turns `MarketFreshness` into `WindowView[]` (consensus `bps / 100`, ISO times from unix seconds).

### 2.11 Copy rules

`tests/showcase-claims.ts:6` bans `under construction`, `deployed`, `live deployment`, `public deployment`, `after deployment`, `verified locally`, `local verification` and `implemented`; `:7` bans invitations (`connect wallet`, `sign up/in`, `join the`, `suggest a question`, `start trading`); `PLATFORM_NAMES` bans competitor names. The word "testnet" is already used site-wide (`TestnetStrip.tsx`) and is allowed. "Live" alone is not banned, but the brief for the website says no project-status labels, so visible copy says "testnet" and describes where the data comes from rather than calling it live. Wording to use:
- Section and page labels: "Testnet markets", "Testnet market N".
- Source line: "Read from the public API at <UTC time> · Base Sepolia testnet · Test assets have no value".
- Notes: keep "(reported)" on the analysed count, the changed-source count and each change, and "Reported by the forecasters; an archived snapshot can be checked against its hash." only where a snapshot is shown (not on live pages).
- Errors: "The API could not be reached." "The API is busy; try again in N seconds." "No testnet market with this id." "Try again".
- Never: "live deployment", "deployed", "implemented", "coming soon", "sign in", "connect", "trade".
`apps/web/lib/` is not scanned, so all visible strings sit in `app/` and `components/`. Task 8 adds the new files to the list in `tests/web-claims.test.ts:76-96` and keeps `assertShowcaseClean` over them.

### 2.12 Docs to update (Task 10, and per task where a pin forces it)

- `docs/D1_EVENT_DRIVEN_FORECASTING.md`: lines 5, 70 and 185 (the last is the follow-up bullet about live data); the table row for OQ9 and OQ10 get a revised note; a "Live data" section.
- `docs/superpowers/plans/2026-11-23-direction-1-event-driven-forecasting.md`: below OQ9 and OQ10, and in "Out of scope" (line 741), a line "Revised 2026-12-08: see the live-freshness plan" with the new decision. Nothing else in it changes.
- `docs/ARCHITECTURE_GUIDE.md:46`: the sentence "it does not show live API market data" is now false.
- `docs/DOMAIN.md:11` (stale): the API row says "Not deployed"; it is served at `https://api.blinkmarket.xyz`. Add the CORS origin to the row.
- `docs/M4_WEB_SHOWCASE_DELIVERY.md:7,20,130`: "no live API calls" and "the site makes no live calls" get a dated update line; its github.io base-path section (`:128-140`) is history and is left as is except one line pointing to `docs/DOMAIN.md` for the current address.
- `docs/OPERATIONS.md`: the identity matrix row "Web: the static site does not connect to the backend" is false now; add the CORS and caching section and the `API_CORS_ORIGINS` variable; `deployments/base-sepolia/env.example` and `scripts/deploy-preflight.ts` (with `tests/deploy-preflight.test.ts`) know the variable.
- `docs/AWS_DEPLOYMENT_PLAN.md:146-155`: add a sentence that the two freshness routes also get no cache rule, and why (OQ16).
- `apps/web/content/docs/client.md`: the method table, count 38, and a note that `getMarketFreshness` is the audit path. `apps/web/content/docs/forecaster.md`: in the existing "Read how fresh a market is" bullet (a role page keeps exactly its six H2 sections, `tests/agent-docs-coverage.test.ts:34-42`), name the route. `apps/web/content/docs/api.md` lists routes from the OpenAPI document (the marker `API_INDEX_MARKER`), so the new routes appear once their contracts carry descriptions.
- `docs/D1_EVENT_DRIVEN_PROGRESS.md`: a section per task at its checkpoint (the controller writes it).

---

## 3. Decided questions

All four are decided, each as option (a): OQ16 on 2026-12-08 with the teammate who runs the API host, confirmed by the user on 2026-12-09, and OQ17 to OQ19 by the user on 2026-12-09. The options below stay as the record of what was weighed; the plan implements the decided option.

**OQ16. Does Cloudflare cache the two freshness routes?** *Decided 2026-12-08: (a).* Agreed on pull request #36 by the teammate who runs the API host (gate G1), replacing the cache rule they had offered on #33. The user confirmed it on 2026-12-09.
- **(a) No cache rule. Chosen.** It matches `docs/AWS_DEPLOYMENT_PLAN.md:146-155` ("Add no cache rule for any other `/v1/*` route"). The API's own caches already bound the work, and the per-IP limit is applied at the origin whatever the edge does. A cache that ignores `Vary: Origin` could store a response that has no `Access-Control-Allow-Origin` (the first request came from a non-browser) and then serve it to the site, which the browser would refuse. Cost: every request reaches the API host; at 30 s server caching that is cheap.
- **(b) A rule with Edge TTL "use cache-control header if present".** Saves origin traffic. Cost: the `Vary` risk above, a second place to purge, and the rate limit sees only edge misses.
- **(c) (b), with the API always sending `Access-Control-Allow-Origin` for the single configured origin.** Makes a cached response origin independent, at the price of a CORS header on requests that did not ask for one. Not needed unless traffic proves (a) too costly.

**OQ17. How big is the batch?** *Decided on 2026-12-09: (a).*
- **(a) At most 20 markets, `windows` 4 (default) or 10, 5 notes per deadline. Recommended.** One page of the list (the default page size is 20, `packages/schemas/src/read-api.ts:26-29`), worst case 1,000 note reads (about 2,461 operations), 400 by default (about 1,021). The default is 4 because STALE needs 3 windows behind an answered one, which 3 windows cannot show (section 2.3).
- **(b) 50 markets.** One call for a larger page. Cost: worst case 2.5 times the work, and a longer cold response.
- **(c) No batch cap but the existing 100-item list limit.** Not recommended: the work is then bounded only by the list size.

**OQ18. What does a live page show from the notes?** *Decided on 2026-12-09: (a). Option (b) is planned as a later stage at the user's request.*
- **(a) Counts, window times, and the changed source's address as text. Recommended.** Everything comes from `WindowSummary`; no forecaster-written free text, snapshot hash or per-forecaster move reaches the site. Cost: the live "What changed" is plainer than the sample's (no summary line, no moves).
- **(b) Also the note's `summary`, each forecaster's move and the snapshot hash.** Needs the response to carry them (a larger schema, up to 2,000 characters per summary per forecaster) and a rule for showing agent-written text on the public site. Cost: a content-moderation question and a bigger response; it is planned as a separate later stage, not part of this plan.

**OQ19. How does the list show markets when there are more than 100?** *Decided on 2026-12-09: (a).* `/v1/markets` is ordered by id ascending (`http.ts:284-288`).
- **(a) Read the first 100 and show them newest first; say so when `next` is not null. Decided for now.** The testnet has few markets. Cost: with more than 100 markets the newest are missing from the list.
- **(b) Add a descending order option to `/v1/markets`.** A change to an existing public route and its pins (`tests/market-read.test.ts`); no contract change. Do it when the count approaches 100.

---

## 4. Tasks

Each task is one pull request from its own branch, made by one implementer in its own git worktree, reviewed by a different agent, and merged by the controller after its checks and the review (`AGENTS.md`, "Agent roles and delegation"). Every brief tells the agent that internal docs are English and that tracked files name no machine or account. A task states its red tests first. Every task runs `pnpm check`, plus the rows named. An implementer does not commit or push; the controller does.

| Order | Task | Depends on |
| --- | --- | --- |
| 1 | Schemas and the data layer | none |
| 2 | The freshness route and the parity test | 1 |
| 3 | The batch route | 2 |
| 4 | CORS | none (parallel with 1 to 3) |
| 5 | Client methods and docs | 2, 3 |
| Gate G1 | Teammate deploys the API and runs section 6 | 1 to 5 merged |
| 6 | Web view type (no behaviour change) | none (may merge before G1) |
| 7 | The browser reader | 1 (schemas), 6 |
| 8 | The live market page | 7, G1 |
| 9 | The live section on `/markets` | 7, 8, G1 |
| 10 | Docs and the operations record | all |

Tasks 8 and 9 merge only after G1 passes: a merge to `main` starts the Pages deploy, and a page that calls routes the API does not have yet would show errors to visitors. Task 6 and the schema part of Task 1 are safe earlier.

### Task 1: Schemas and the data layer

**Files:** create `packages/schemas/src/freshness.ts`; modify `packages/schemas/src/index.ts`, `packages/ports/src/forecasts.ts`, `packages/ports/src/content.ts`, `packages/adapters/src/forecast-store.ts`, `packages/adapters/src/content-store.ts`; tests `tests/freshness-schema.test.ts`, `tests/postgres/forecast-freshness.test.ts`, `tests/postgres/content-suggestions.test.ts` (one case).

- [ ] **Red.** In `tests/freshness-schema.test.ts`: `FreshnessWindow accepts a WindowSummary plus consensusBps and rejects an unknown key`; `consensusBps outside 1..9999 is refused, null is accepted`; `MarketFreshness equals FreshnessView plus marketId and windows`; `the batch item is either a freshness or an error, never both`; `capWindowEvidence keeps the newest entries while there are at most 5 and their url text is at most 8,192 bytes, counts the rest in evidenceOmitted, measures each url as the UTF-8 length of its JSON.stringify, always keeps the first entry (a single 2,048-character url of `"`, lone surrogates or 4-byte characters, up to 12,290 bytes even though it is over the cap) and leaves a short list unchanged with evidenceOmitted 0`; `a window of 400 distinct 2,048-character evidence urls full of \" and lone surrogates as well as 4-byte characters, capped and put in a 60-window MarketFreshness, serialises below 1 MiB (about 780 KB at the worst)`; `a batch response of 20 items serialises below 16 KiB`; `windows for the batch is 4 or 10 and for the single route 1 to 60`. In `tests/postgres/forecast-freshness.test.ts` (real PostgreSQL, as the runtime login): `latestClosedWindows returns the newest N closed windows newest first and skips open and upcoming ones`; `a market with 150 windows returns the latest 120 rows (60 deadlines) in one call`; `closedAnswerRows counts standing answers with and without content, ignores withdrawn answers, and returns the first N with content in submission-id order`; `closedAnswerRows caps per deadline: for a deadline with a daily and a pre-close window it pools the answers (the first window's first, then the second's) and returns the first N with content across both, with their horizons`; `a window with no answers has zero counts`. In the content test: `getUpTo returns null for an unknown hash, bytes null for an object over the limit without reading it, and verified bytes otherwise`; `getUpTo throws for damaged bytes`.
- [ ] **Green.** Add the schemas of section 2.2 and 2.3 (`FreshnessWindow`, `MarketFreshness`, `MarketFreshnessBatch`, the query schemas) and `capWindowEvidence` with its two constants (5 entries, 8,192 bytes), and export them. Add `latestClosedWindows`, `closedAnswerRows` and `getUpTo` to the ports and the PostgreSQL adapters. No migration; if a query needs an index, stop and report instead of adding one.
- [ ] **Verify.** `pnpm check`; `pnpm build` (`@blink/schemas` is web-consumed: its `exports` must reference real `.ts` files, and passing tsx tests does not prove Turbopack compatibility); `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs` (`packages/schemas` is a site input and the web consumes it); `pnpm build:services` then `pnpm test:service-build`; `pnpm test:postgres` and `pnpm drill:restore:test`.
- **Pinned tests to update:** none expected; `tests/postgres/content-suggestions.test.ts` gets the added case.

### Task 2: The freshness route and the parity test

**Files:** create `packages/application/src/freshness.ts`; modify `packages/schemas/src/http.ts` (the operation), `packages/application/src/forecasts.ts` (path, dispatch, content dependency, the extracted consensus helper), `packages/application/src/index.ts` if it re-exports services, `apps/api/src/main.ts:161`, `apps/api/src/routes.ts`, `scripts/alpha/platform.ts:647`, `tests/helpers/forecast-fixture.ts:165`; tests `tests/market-freshness.test.ts`, `tests/market-read.test.ts`, `tests/api-route-services.test.ts`.

- [ ] **Red.** In `tests/market-freshness.test.ts`, on the PGlite forecast fixture with a pinned clock and a file or memory content store:
  - `the route returns a FreshnessView equal to getMarketFreshness over the same market` (the parity test: a stub client implemented over `app.inject` of the existing routes, `asOf` taken from the response; compared field by field and window by window with `consensusBps` stripped, and with the client's windows passed through `capWindowEvidence` first, because the response carries the capped evidence: the test compares through the cap and says so; the `FreshnessView` fields are compared as they are);
  - `a window with more than 5 changed sources returns the newest 5, evidenceOmitted for the rest, and the same evidenceChangedAt as the client over the uncapped windows`;
  - `the worst-case response (60 windows, every window with 400 distinct 2,048-character changed sources full of `\"`, lone surrogates and 4-byte characters) is below 1 MiB and is read by the web reader's size check`;
  - `a deadline with a daily and a pre-close window, both answered, with more than N notes in all: the first N with content across both are read and the rest are unfetched, equal to the client` (run through the batch route, N = 5, and through a test-only notes-per-deadline option of the reader for the single route);
  - `windowsBehind, level, analysedAt and evidenceChangedAt match the client for a market with a gap of two windows`;
  - `a market with 150 windows computes only the latest 60 deadlines, and windows 30, 10 and 1 each equal the client with that windows value (the answer is cut from the 60)`;
  - `a daily and a pre-close window on one deadline count as one window and consensusBps is the pre-close window's`;
  - `consensusBps equals the consensus route's value for each window`;
  - `a missing note, an invalid note, a note for another window and an oversized note each count as noNote and never fail the call`;
  - `answers beyond 20 with content count as unfetched, answers with NO_CONTENT_HASH as noNote`;
  - `a withdrawn answer is not counted`;
  - `the note-byte budget: a single computation whose notes total more than 16 MiB reads at most 16 MiB (counting content store), reports the rest as unfetched, and gives the same result cold and warm; below the budget it equals the client`;
  - `at most 2 cold computations run at once; a third waits, and a request that finds the bounded queue full or waits too long is 503 CONTENT_UNAVAILABLE with Retry-After and caches nothing`;
  - `a sealed (open) window is not read`;
  - `an unknown market is 404`;
  - `a content store that throws makes the call 503 CONTENT_UNAVAILABLE and caches nothing`;
  - `windows outside 1..60 or an unknown query key is 400 INVALID_REQUEST`;
  - `a 200 carries Cache-Control public, max-age=60 and a 4xx carries no-store`;
  - `a second call within 30 s reads nothing new (counting store and content store)`; `a missing note is not looked up again within 60 s; a note uploaded after a first call that found none is read by the first computation after both the 30 s response cache and the 60 s missing-note cache have expired`;
  - `two simultaneous calls share one computation`;
  - `windows 1, 10, 30 and 60 on one market create one response cache entry`; `the response cache never holds more than 1,000 entries or 16 MiB and evicts the least recently used`; `the window, note and missing-note caches stay within their bounds and evict the least recently used`;
  - `a cold read of the 5-forecaster, 60-deadline fixture costs the 124 queries, 300 lookups and 300 file reads of section 2.4, and a warm repeat inside 60 s costs 3 queries and no note lookup`;
  - `an anonymous call needs no key`.
  In `tests/market-read.test.ts:315-321` the filter must now also exclude `freshness` (as it excludes `forecast` and `consensus`); expect it red until changed. In `tests/api-route-services.test.ts` add the new path to the rate-limit case: `the freshness route is limited by the public read bucket`.
- [ ] **Green.** The operation with a description that states the access, the limits and "notes are reported by forecasters"; the reader of section 2.2 and 2.4; the three callers pass `content`; `routes.ts` gets the entry.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs` (the task changes `packages/schemas`, which the web consumes and which is a site input); `pnpm build:services` then `pnpm test:service-build`; `pnpm test:postgres` and `pnpm drill:restore:test`; `pnpm alpha:local` (the local alpha builds the forecast service).
- **Pinned tests to update:** `tests/market-read.test.ts:315-321` (filter), `tests/web-openapi-index.test.ts` and `tests/web-docs-lib.test.ts` if the docs index lists the new operation, `tests/api-route-services.test.ts`.

### Task 3: The batch route

**Files:** modify `packages/schemas/src/http.ts`, `packages/application/src/freshness.ts`, `packages/application/src/forecasts.ts`, `apps/api/src/routes.ts`; tests `tests/market-freshness.test.ts`, `tests/market-read.test.ts`.

- [ ] **Red.** `a batch item equals getMarketFreshness with notesPerWindow 5 for the same market and windows, without its windows array`; `items come back in request order`; `an unknown id is an item with error NOT_FOUND and the other items are present`; `a content failure for one market is an item with UNAVAILABLE and the response is no-store`; `a duplicate id, 21 ids, no ids, a non-numeric id, windows 3 or windows 11 is 400`; `the batch and the single route share the window and note caches (the answer rows, consensus and note bytes of a market read by one are not read again by the other)`; `a batch of 20 markets at the default reads at most 400 notes and at 10 windows at most 1,000 (counting content store)`; `windows 4 and 10 on one market create two response cache entries and no more`; `a market answered once, then unanswered for three closed deadlines, reads STALE with windows 4`; `a deadline with a daily and a pre-close window pools its 5 notes as the client does` (the case of Task 2, run here for the batch); `the batch route is not captured by the :id route and /v1/markets/freshness is not read as market "freshness"`; `consensusBps is the latest answered window's`; `a batch call reads at most 8 MiB of notes in all (counting content store) and reports the answers beyond the budget as unfetched`; `the batch and the single route share the global limit of 2 cold computations`.
- [ ] **Green.** The operation, the handler and the caches reuse of section 2.3.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs` (the task changes `packages/schemas`, a web-consumed site input); `pnpm build:services` then `pnpm test:service-build`; `pnpm test:postgres` and `pnpm drill:restore:test`; `pnpm alpha:local`.
- **Pinned tests to update:** `tests/market-read.test.ts` filter (the batch path starts `/v1/markets`), the docs index tests.

### Task 4: CORS

**Files:** create `apps/api/src/cors.ts`; modify `apps/api/src/server.ts`, `apps/api/src/config.ts`, `apps/api/src/main.ts`, `deployments/base-sepolia/env.example`, `scripts/deploy-preflight.ts`; tests `tests/api-cors.test.ts`, `tests/api-config.test.ts`, `tests/deploy-preflight.test.ts`.

- [ ] **Red** (`tests/api-cors.test.ts`, `buildApi` with fake services):
  - `an allowed Origin gets Access-Control-Allow-Origin equal to it, Vary: Origin and Expose-Headers Retry-After`;
  - `a disallowed origin and a request with no Origin get no Access-Control-Allow-Origin and still get Vary: Origin`;
  - `no response ever carries Access-Control-Allow-Credentials or a wildcard origin`;
  - `a 429 from the public read limit carries the CORS headers`; `a 404 and a 400 from a public route do too`;
  - `a POST route, an admin route, a forecast:write route and /v1/health carry no CORS header, even for an allowed origin`;
  - `OPTIONS on a public GET path answers 204 with Allow-Origin for an allowed origin, Allow-Methods GET, HEAD, OPTIONS, Max-Age 600, and no Allow-Headers`; `OPTIONS with a disallowed origin has no Allow-Origin`; `OPTIONS is not rate limited`;
  - `HEAD behaves like GET`; `with no corsOrigins option nothing changes` (all existing tests).
  In `tests/api-config.test.ts`: `API_CORS_ORIGINS defaults to https://blinkmarket.xyz`; `an empty value disables CORS`; `a wildcard, a path, a trailing slash, an http non-loopback origin and a duplicate are refused with INVALID_API_CORS_ORIGINS`; `a loopback http origin is accepted`. In `tests/deploy-preflight.test.ts`: `an invalid API_CORS_ORIGINS fails preflight; an absent one passes`.
- [ ] **Green.** As section 2.5. The hook is registered before the rate-limit hook (`server.ts:144`).
- [ ] **Verify.** `pnpm check`; `pnpm build:services` then `pnpm test:service-build`.
- **Pinned tests to update:** none; `tests/api-route-services.test.ts` must pass unchanged.

### Task 5: Client methods and docs

**Files:** modify `packages/client/src/index.ts`, `apps/web/content/docs/client.md`, `apps/web/content/docs/forecaster.md`, `tests/client.test.ts`, `tests/agent-docs-coverage.test.ts` (count only), `tests/client-freshness.test.ts` (one parity case).

- [ ] **Red.** `getFreshness calls GET /v1/markets/7/freshness?windows=30 and parses the contract response`; `getFreshnessBatch sends ids as a comma list and refuses 21 ids before any request`; `a response that fails the schema throws`; `the client.md method count is 38 and its table names both methods`; `the forecaster page names the freshness route and still has six H2 sections`; `pages cite only real routes` (existing) passes with the new citations.
- [ ] **Green.** The two methods; docs as in 2.6 and 2.12.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs` (docs content is web content); `pnpm test:contracts`, `pnpm test:anvil`, `pnpm test:contracts:seeds` (the client talks to the chain).
- **Pinned tests to update:** `tests/agent-docs-coverage.test.ts:299-302` (36 to 38) with `client.md:59`.

### Gate G1: the API operation (teammate)

After Tasks 1 to 5 are merged, the teammate deploys the API image, sets `API_CORS_ORIGINS` and runs section 6. The teammate who runs the API host took this gate on pull request #36 and posts the results as text on #33. The controller starts Tasks 8 and 9 only when the teammate reports the checklist green. This plan does not deploy anything.

### Task 6: Web view type, no behaviour change

**Files:** create `apps/web/content/market-view.ts`; modify `apps/web/content/sample-markets.ts`, `apps/web/components/markets/ForecastChart.tsx`, `apps/web/components/markets/EvidenceChanges.tsx`, `apps/web/components/markets/FreshnessLine.tsx`, `apps/web/components/MarketLedger.tsx`, `apps/web/app/markets/[id]/page.tsx`; tests `tests/web-sample-markets.test.ts`, `tests/browser/market-detail.spec.ts` (unchanged assertions).

- [ ] **Red** (in `tests/web-sample-markets.test.ts`): `market-view.ts imports neither @blink/schemas nor zod`; `the helpers are re-exported by sample-markets.ts and give the same results as before for every sample` (captured values); `no sample id is "live"`; `a window with a null consensus leaves a gap in the consensus path and has no point` (a pure helper test over the path builder, extracted if needed); `FreshnessLine shows the without-a-readable-note span only when noNote + unfetched > 0`; `an absent snapshot, summary and moves render no line` (render to string).
- [ ] **Green.** Section 2.10. The sample page passes `sample` to the chart. No sample value, testid, text or class changes.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs`.
- **Pinned tests to update:** none may change what they assert; `tests/web-sample-markets.test.ts:231-236` must still pass (the chart's graph stays free of schemas).

### Task 7: The browser reader

**Files:** create `apps/web/lib/api/config.ts`, `apps/web/lib/api/reader.ts`, `apps/web/lib/api/to-view.ts`; modify `apps/web/package.json` only if a script is needed (no new dependency); tests `tests/web-api-reader.test.ts`, `tests/web-no-wallet.test.ts` (one case).

- [ ] **Red** (`tests/web-api-reader.test.ts`, with a stub `fetch`):
  - `the default base is https://api.blinkmarket.xyz and NEXT_PUBLIC_BLINK_API_URL replaces it`; `a base that is not an origin, or is http and not loopback, throws`;
  - `a request is a GET with no custom header, credentials omit and redirect error`;
  - `an id that is not a positive integer makes no request`;
  - `a valid body is returned parsed; a body that fails the schema is INVALID`;
  - `404 is NOT_FOUND, 429 is RATE_LIMITED with retryAfterSeconds, 503 is SERVER, a thrown fetch and an abort are UNREACHABLE`;
  - `a body over 1 MiB is refused unparsed`; `a request that takes over 10 s is aborted`;
  - `to-view maps consensusBps to percent, evidenceOmitted to changesOmitted, unix times to ISO, keeps keys unique for a daily and a pre-close window on one date, and leaves summary, moves and snapshot undefined`;
  - `the reader files import nothing from @blink/client or viem` (extends the scan of `tests/web-no-wallet.test.ts`).
- [ ] **Green.** Section 2.7. Record the size of the client chunk of `/markets/live/` once Task 8 exists; here record the size of a build that imports the reader.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs`.

### Task 8: The live market page

**Files:** create `apps/web/app/markets/live/page.tsx`, `apps/web/app/markets/live/page.module.css` if needed, `apps/web/components/markets/LiveMarket.tsx` (+ CSS module); modify `scripts/check-pages-export.mjs` (key file), `tests/web-claims.test.ts`; tests `tests/browser/live-market.spec.ts`, `tests/browser/helpers.ts` (a `stubApi(page, routes)` helper), `tests/browser/routes.spec.ts`.

- [ ] **Red** (Playwright, API stubbed with `page.route` on the API origin; nothing reaches the network):
  - `/markets/live/?id=7 draws the title, the consensus, the freshness line with its level, the chart with one point per window and the What changed section from the stubbed responses`;
  - `a change is shown with its source host and path as text, with no link, no summary and no snapshot line`;
  - `a window with a null consensus leaves a gap and the table row says "No answers"`;
  - `a 404 from the market route shows "No testnet market with this id" and a link to /markets/`; `an id of "abc" does the same without a request`;
  - `a network failure, a 429 with Retry-After 12, a 503 and an invalid body each show their own message and a Try again button that reloads once`;
  - `the page has noindex and no Sample data text`;
  - `the page makes exactly two API requests, both GET with no Authorization header`;
  - `routes.spec: /markets/live/?id=7 is 200 with no console errors and no overflow at 375 px` (with the stub);
  - `the export check lists markets/live/index.html`.
  In `tests/web-claims.test.ts` add the new files to the scanned list: `no status words, invitations or platform names`, and the copy of section 2.11.
- [ ] **Green.** Section 2.8. `useSearchParams` inside `<Suspense>`.
- [ ] **Verify.** `pnpm check`; `pnpm build`; `pnpm test:browsers`; `pnpm build:pages && node scripts/check-pages-export.mjs`. Also run the browser suite against the export once (`PW_BASE_URL` with `scripts/serve-pages.mjs`) and record it, because the default run uses `next start`, not the export. If the host cannot run browsers, report that and rely on the `browsers` CI job.
- **Pinned tests to update:** `tests/browser/routes.spec.ts` (adds the route and the API stub for `/markets`, which Task 9 also needs).

### Task 9: The live section on `/markets`

**Files:** create `apps/web/components/markets/LiveMarkets.tsx` (+ CSS module); modify `apps/web/app/markets/page.tsx`, `apps/web/components/MarketLedger.tsx` only if rows are shared, `tests/web-claims.test.ts`, `tests/browser/live-market.spec.ts`, `tests/browser/routes.spec.ts`.

- [ ] **Red:**
  - `/markets lists stubbed markets newest first, each linking to /markets/live/?id=N, with the mode tag and state`;
  - `freshness comes from one batch request for the open markets among the 20 newest, and no other freshness request is made`;
  - `a batch item with error shows its row without freshness`;
  - `an empty market list says "No testnet markets yet." and the sample ledger still renders`;
  - `an unreachable API shows the error line, the sample ledger is unchanged and the page has no console errors beyond the handled one` (the helper marks the expected failed request);
  - `the sample links and the sample-01 click-through test still pass`;
  - `/markets has no horizontal overflow at 375 px with six live rows`;
  - `copy: no status words, "reported" next to each note-derived figure`.
- [ ] **Green.** Section 2.9; line 25 of the page no longer claims the whole page is static.
- [ ] **Verify.** As Task 8.

### Task 10: Docs and the operations record

**Files:** the docs of section 2.12; `docs/D1_EVENT_DRIVEN_PROGRESS.md` is written by the controller at each checkpoint. No code.

- [ ] **Red.** `tests/agent-docs-coverage.test.ts` and `tests/web-docs-lib.test.ts` stay green; add a docs test, `OPERATIONS.md names API_CORS_ORIGINS and the freshness routes` in an existing docs test file.
- [ ] **Green.** The edits of section 2.12 and the checklist of section 6 copied into `docs/OPERATIONS.md` without any value that is a secret, a host path or a machine detail.
- [ ] **Verify.** `pnpm check`. If a changed file is under `apps/web/`, also `pnpm build`, `pnpm test:browsers` and `pnpm build:pages && node scripts/check-pages-export.mjs`.

### Checkpoint procedure (per task)

After the verification rows pass and a reviewer approves with no unresolved Critical or High finding (at most two review rounds; Lows are recorded, not fixed), the controller reads the final diff, commits with its own identity, opens the pull request, and merges it after CI is green. The controller then adds the task's section to `docs/D1_EVENT_DRIVEN_PROGRESS.md` with the scope that landed, the real command results, any limit ("not run locally; CI ran it"), and does not label the stage complete before Task 10. The nightly autonomous drill is not a row for this plan: no reference agent or market-lifecycle code changes, but its next nightly result after each merge is noted.

---

## 5. Test data, in one place

- Worked example for the parity test: one market, 3 forecasters, 6 closed windows. Windows 1 to 3 answered by all three; window 4 by one (a carry-forward note); windows 5 and 6 unanswered. Expected: `lastAnsweredWindow` is window 4, `windowsBehind` 2, `level` `AGING`; with a seventh unanswered window `windowsBehind` 3 and `level` `STALE`. Window 2's notes: two `analysis` notes both report `https://example.com/a` as `CHANGED`, so its change has `witnesses` 2; one note names another market and counts as `noNote`.
- Windows for the batch: a market answered in the oldest of 4 closed deadlines and in none of the 3 after it reads `STALE` with `windowsBehind` 3 at `windows=4`; the same market read with 3 windows would read `NONE`, which is why the batch does not accept 3.
- Pooled deadline: one deadline with a daily and a pre-close window, 4 answers with a note in each (8 in all) and a limit of 5: the first 4 of the daily window and the first of the pre-close window are read; 3 are `unfetched`. A per-window limit would read all 8.
- Evidence cap: one window whose notes report 12 distinct changed sources. The response has the newest 5 and `evidenceOmitted` 7; `evidenceChangedAt` is the newest source's `observedAt`.
- Cost test: a counting store and a counting content store assert the numbers of section 2.4 (cold: 1 + 1 + 1 + 1 + 2 per window queries, plus one lookup and one file read per note; warm inside 60 s: 3 queries and no lookup; after 60 s: one lookup per answer that still has no note).

---

## 6. Operations checklist for the teammate

Nothing here needs a secret. `<market id>` is any id from `GET https://api.blinkmarket.xyz/v1/markets`. Do the steps in order; stop and report at the first mismatch.

**A. Configuration (API host)**
1. Deploy the API image built from the merged Tasks 1 to 5 (release process as for any API change; the platform holds no key).
2. In the API's environment file add one line: `API_CORS_ORIGINS=https://blinkmarket.xyz`. It is also the default when the variable is absent, so setting it only makes the choice visible in the deploy record. Use no wildcard, no `www` origin (it redirects to the root), no trailing slash. An empty value turns CORS off.
3. Run `pnpm deploy:preflight <env-file>` on the file; it must pass.
4. Restart the API. Caddy needs no change: confirm it adds no `Access-Control-*` header of its own (two sets of CORS headers make a browser refuse the response).
5. Cloudflare: add **no** cache rule for `/v1/markets/*` or `/v1/markets/freshness` (OQ16 (a)). The only cache rule stays `/v1/content/*` (`docs/AWS_DEPLOYMENT_PLAN.md:146-155`).

**B. Checks from outside the host**

1. Freshness route, allowed origin:
   `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets/<market id>/freshness'`
   Expect: `HTTP/2 200`; `access-control-allow-origin: https://blinkmarket.xyz`; `access-control-expose-headers: Retry-After`; `vary: Origin` (it may list more fields); `cache-control: public, max-age=60`; `cf-cache-status: DYNAMIC` (a `HIT` or `MISS` means a cache rule exists: remove it); no `access-control-allow-credentials`.
2. Same, other origin: `-H 'Origin: https://example.com'`. Expect: 200, **no** `access-control-allow-origin`, `vary: Origin` present.
3. Same, no `Origin` header. Expect: 200, no `access-control-allow-origin`.
4. Preflight: `curl -sSI -X OPTIONS -H 'Origin: https://blinkmarket.xyz' -H 'Access-Control-Request-Method: GET' 'https://api.blinkmarket.xyz/v1/markets/<market id>/freshness'`. Expect: `204`; `access-control-allow-origin: https://blinkmarket.xyz`; `access-control-allow-methods: GET, HEAD, OPTIONS`; `access-control-max-age: 600`; no `access-control-allow-headers`.
5. Batch route: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets/freshness?ids=<market id>'`. Expect the same headers as step 1.
6. The list and market routes: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets'` and `.../v1/markets/<market id>`. Expect the allow-origin header, `vary: Origin`, and their existing `cache-control: no-store`.
7. A route that is not a public read has no CORS header: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/health'` must show **no** `access-control-allow-origin`.
8. Limit with CORS: this step is optional and spends the burst. Over 60 quick requests to `/v1/markets`, the first 429 must carry `access-control-allow-origin`, `retry-after` and `cache-control: no-store`.
9. Rate-limit client key: from two different networks, the 429 count must be per real client IP (`docs/AWS_DEPLOYMENT_PLAN.md:133-138`).

**C. Report** back the status line and the headers listed above for steps 1 to 7, as text, on #33. Do not post cookies, tokens or env-file contents.

**Cloudflare caching, decided: do not add a rule (OQ16 (a)).** The AWS plan says to add none for other `/v1/*` routes. The freshness routes already cache in the API for 30 seconds and tell browsers to keep them for 60, the per-IP limit is enforced at the origin, and a cache that ignores `Vary: Origin` can strip the CORS header from the answer the site needs. Revisit only if the origin shows load that the API caches do not absorb.

**Rollout order.** Merge Tasks 1 to 5; the teammate deploys and runs this list; only then merge Tasks 8 and 9, whose merge starts the Pages deploy. If the checklist fails after the site is live, the live parts show their error state and the rest of the site works; fix the API and nothing in the site needs to change.

---

## 7. Risks

- **R1. A heavy first request.** About 724 operations on a cold single read of a 5-forecaster market (about 364 for 30 windows), about 2,524 at the adversarial worst case, and up to about 2,461 for a cold batch at 10 windows (section 2.4). Mitigated by the bounded caches (including the 60 s missing-note cache), single flight, the cache key space (3 entries per market), the bounds, and one limiter token per call; a cold, adversarial worst case would be about 75 MiB of note reads, but the note-byte budget cuts it to at most 16 MiB per single request and 8 MiB per batch call, and at most 2 cold computations run at once, so about 32 MiB of note reads are in flight at the most (the rest wait, bounded, or get 503 with Retry-After). If the first week of traffic shows load, lower the bounds before adding an edge cache.
- **R2. In-process caches are per API instance.** One instance runs today (`docs/AWS_DEPLOYMENT_PLAN.md`); with several, each warms its own cache and the limiter is already per process.
- **R3. Bundle size.** The reader brings `zod` and the schema module into the client bundle, and `@blink/schemas` has no `sideEffects: false`. Task 7 records the size; a package-level flag is a separate reviewed change.
- **R4. Untrusted display text.** Source URLs from notes and spec text are shown as plain text only. A forecaster can put an offensive but valid https URL in a note; the site labels it "reported" and never links it. Showing more text (OQ18 (b)) is a planned later stage, not part of this plan.
- **R5. The list shows the oldest 100 markets** by decision (OQ19 (a)); a descending order option (OQ19 (b)) stays a later option for when the count approaches 100.
- **R6. Time skew.** `asOf` is the database clock; the page prints it in UTC and does not compare it with the visitor's clock.
- **R7. A site rebuild changes the API address.** `NEXT_PUBLIC_BLINK_API_URL` is inlined at build time; moving the API host means a site deploy.
- **R8. `packages/schemas` is a site input** (`scripts/site-inputs.mjs:9-23`), so merging Task 1 starts a Pages deploy that changes nothing visible. It is harmless and expected.
- **R9. Not run locally is not a pass.** Commands that the working host cannot run (browsers, PostgreSQL, Docker, Anvil) are reported as not run with the reason and rely on their CI jobs after the push; the plan's tasks are not complete until those jobs are green on the pushed commit.

---

## 8. Review 1 Lows, recorded

Notes for implementers from the first review. They are recorded, not fixed in the places they refer to.

- "Gate G1" clashes with Q13's gates G1 to G5; implementers call it the API gate.
- OQ16 to OQ19 clash with Q13's OQ-16..OQ-19 numbering; read them as LF-OQ1..LF-OQ4.
- The sample page copy is at `apps/web/app/markets/[id]/page.tsx:77,117,182`, not `:53,86,146`.
- `tests/agent-docs-coverage.test.ts` derives the method count from the source; Task 5 edits `client.md:59`, not the test.
- `CONTENT_UNAVAILABLE` is `retryable: false` (`content.ts:107`).
- The cold-cost arithmetic of the first draft (about 215 operations) was wrong; section 2.4 now carries the corrected figures (about 364 for a 30-window read, about 724 for the 60 deadlines the route computes).
- The CORS route set is its own set, not the rate limiter's (which includes `/v1/health` and `/health/ready`). Fixed in section 2.5 after a teammate's comment on pull request #36.
- `tests/web-no-wallet.test.ts` forbids viem-like dependency names only; the Task 7 reader-import test is the real guard.
- `MarketDetail` and `MarketsPage` are strict objects: a new API field makes the deployed site show INVALID until the site is rebuilt (risk).
