import { expect, type Page, type Request } from "@playwright/test";

/**
 * PW_BASE_URL runs the suite against the GitHub Pages export (e.g. http://127.0.0.1:3300/, served by
 * scripts/serve-pages.mjs). Tests navigate with "./path" so it resolves under that base path; attribute checks use href().
 */
export const BASE_PATH = new URL(process.env["PW_BASE_URL"] ?? "http://127.0.0.1/").pathname.replace(/\/$/, "");

/** True when the suite runs against the static export, which sets trailingSlash; `next start` renders no trailing slash. */
export const IS_EXPORT = process.env["PW_BASE_URL"] !== undefined;

/** The URL the app renders for a root-relative path: base path prefix, plus the export's trailing slash on page paths. */
export function href(path: string): string {
  const slash = IS_EXPORT && !path.endsWith("/") && !/\.[^/]+$/.test(path) ? "/" : "";
  return `${BASE_PATH}${path}${slash}`;
}

/** Scroll to the bottom in small steps so scroll-driven and IntersectionObserver reveals both fire. */
export async function scrollThrough(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const step = Math.max(100, Math.round(window.innerHeight / 4));
    let y = 0;
    for (;;) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 80));
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (y >= max) break;
      y = Math.min(y + step, max);
    }
  });
}

/**
 * Whether a console error is the browser's report of a request that failed on purpose, to a URL under one of
 * the `expected` prefixes. Chromium and WebKit log "Failed to load resource" with the request URL as the
 * message location. Firefox logs a CORS error that names the URL in its text and gives the reason "CORS request
 * did not succeed" (the request never got a response); a CORS rejection of a real response has another reason.
 */
export function isExpectedFailure(text: string, url: string, expected: readonly string[]): boolean {
  if (/^Failed to load resource/.test(text) && expected.some((prefix) => url.startsWith(prefix))) return true;
  const firefox = /^\[JavaScript Error: "Cross-Origin Request Blocked: .*? at (\S+?)\. \(Reason: CORS request did not succeed\)\./.exec(text);
  return firefox !== null && expected.some((prefix) => firefox[1]!.startsWith(prefix));
}

/**
 * Collects page errors and console errors. A request the test made fail on purpose (a stubbed network
 * failure) makes the browser log an error about the failed load; `expectedFailures` lists URL prefixes whose
 * failed load is expected and not an error (see isExpectedFailure for each engine's wording). Any other console
 * error is still reported.
 */
export function watchErrors(page: Page, options: { expectedFailures?: readonly string[] } = {}): string[] {
  const expected = options.expectedFailures ?? [];
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    if (isExpectedFailure(m.text(), m.location().url, expected)) return;
    errors.push(`console.error: ${m.text()}`);
  });
  return errors;
}

/** The origin the site reads the public API from (the default of NEXT_PUBLIC_BLINK_API_URL). */
export const API_ORIGIN = "https://api.blinkmarket.xyz";

/** What a stubbed API route answers. `abort` is a network failure; `raw` is sent as is instead of `body`. */
export type StubResponse = {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  abort?: boolean;
};
type StubHandler = StubResponse | ((url: URL) => StubResponse | Promise<StubResponse>);

/** One request that reached the stubbed API. */
export type ApiRequest = { method: string; path: string; search: string; headers: Record<string, string> };

/**
 * Answers every request to the API origin from `routes` (keyed by path; a function reads the query from
 * the URL it is given) and records it, so a test never reaches the network. A path with no entry is aborted
 * and recorded in `unexpected`.
 * Responses carry a permissive CORS header, as the real API does for the site's origin.
 */
export async function stubApi(
  page: Page,
  routes: Record<string, StubHandler>,
): Promise<{ requests: ApiRequest[]; unexpected: string[] }> {
  const requests: ApiRequest[] = [];
  const unexpected: string[] = [];
  await page.route(`${API_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push({ method: request.method(), path: url.pathname, search: url.search, headers: request.headers() });
    const handler = routes[url.pathname];
    if (handler === undefined) {
      unexpected.push(`${request.method()} ${url.pathname}${url.search}`);
      return route.abort("failed");
    }
    const response = typeof handler === "function" ? await handler(url) : handler;
    if (response.abort) return route.abort("failed");
    return route.fulfill({
      status: response.status ?? 200,
      headers: { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-expose-headers": "Retry-After", ...response.headers },
      body: response.raw ?? JSON.stringify(response.body ?? {}),
    });
  });
  return { requests, unexpected };
}

type ReadEnds = { __readEnds: string[] };
/**
 * Records the path of every response whose body the page's own code has read to its end. The end of a response on the
 * network says nothing about that: the page gets the body later. What the page does with the body follows without a
 * pause, so a read of this record from the test already finds it done. The function it returns says how
 * often each path was read.
 */
export async function watchReads(page: Page) {
  await page.addInitScript(() => {
    const ends: string[] = ((window as unknown as ReadEnds).__readEnds = []);
    const send = window.fetch.bind(window);
    window.fetch = async (...request) => {
      const response = await send(...request);
      const body = response.body;
      if (body === null) return response;
      const open = body.getReader.bind(body) as () => ReadableStreamDefaultReader<Uint8Array>;
      const getReader = () => {
        const reader = open();
        const read = reader.read.bind(reader);
        reader.read = async () => {
          const part = await read();
          if (part.done) ends.push(new URL(response.url).pathname);
          return part;
        };
        return reader;
      };
      Object.defineProperty(body, "getReader", { value: getReader });
      return response;
    };
  });
  return async (paths: readonly string[]) => {
    const ends = await page.evaluate(() => (window as unknown as ReadEnds).__readEnds);
    return paths.map((path) => ends.filter((end) => end === path).length);
  };
}

export type PagePart = { path: string; part: string | undefined; prefetch: boolean; answered: boolean };

/** The parts of pages that the browser fetches for a link. (Before them, the static export is asked for the page's headers.) */
export function pageRequests(page: Page): PagePart[] {
  const requests: PagePart[] = [];
  const parts = new Map<Request, PagePart>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.resourceType() !== "fetch" || request.method() === "HEAD" || url.origin !== new URL(page.url()).origin) return;
    const headers = request.headers();
    const part = { path: url.pathname, part: headers["next-router-segment-prefetch"], prefetch: headers["next-router-prefetch"] !== undefined, answered: false };
    requests.push(part);
    parts.set(request, part);
  });
  page.on("requestfinished", (request) => {
    const part = parts.get(request);
    if (part !== undefined) part.answered = true;
  });
  return requests;
}

/** The pages whose content was fetched, one entry for each time. The content is asked for last, with the part all pages share. */
export const contents = (requests: PagePart[]) =>
  requests.filter((r) => r.part?.endsWith("__PAGE__")).map((r) => r.path.replace(BASE_PATH, "").replace(/\/(__next\..*)?$/, "")).sort();
/** Waits until these pages are fetched and every answer is in: a click before that asks for the page itself. */
export const haveArrived = (requests: PagePart[], pages: readonly string[]) =>
  expect.poll(() => ({ pages: contents(requests), open: requests.filter((r) => !r.answered).length }), { intervals: [50] }).toEqual({ pages: [...pages].sort(), open: 0 });

/** Where the visitor is on the page, with what decides it: said in full when a test about it fails. */
export async function placeOf(page: Page) {
  return page.evaluate(() => {
    const parts = [...document.querySelectorAll<HTMLElement>("main > *, main section, [data-testid=reasoning-room], main svg[role=img], main table, footer")];
    const sizes = parts.map((el) => {
      const { top, height } = el.getBoundingClientRect();
      return `${el.dataset["testid"] ?? el.getAttribute("aria-labelledby") ?? el.tagName.toLowerCase()} top ${(top + window.scrollY).toFixed(1)} height ${height.toFixed(1)}`;
    });
    const moves = (window as unknown as { __moves?: string[] }).__moves ?? [];
    return { y: window.scrollY, text: `scrollY ${window.scrollY}, page height ${document.documentElement.scrollHeight}\n  ${sizes.join("\n  ")}\n  moves: ${moves.slice(-12).join("; ")}` };
  });
}
export type Place = Awaited<ReturnType<typeof placeOf>>;

/** Notes each change of page and each scroll with the position and the page's height, for the message of a failure. */
export const noteMoves = (page: Page) =>
  page.addInitScript(() => {
    const moves: string[] = [];
    Object.assign(window, { __moves: moves });
    for (const type of ["popstate", "scroll"]) {
      window.addEventListener(type, () => moves.push(`${type} y ${window.scrollY.toFixed(1)} of ${document.documentElement.scrollHeight}`));
    }
  });

/** The page is where it was left. A browser may restore a fraction of a pixel, so one pixel is allowed and no more. */
export async function expectPlace(page: Page, left: Place) {
  await expect(async () => {
    const now = await placeOf(page);
    expect(Math.abs(now.y - left.y), `the page was left at\n  ${left.text}\nand is at\n  ${now.text}`).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
}
