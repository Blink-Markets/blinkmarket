// Optional sub-path for a static export served below a domain's root (NEXT_PUBLIC_BASE_PATH, e.g. "/blinkmarket").
// The Pages build sets none, because the site is served from the root of blinkmarket.xyz.
// Next adds it to <Link>, metadata and fonts itself; plain hrefs/srcs, CSS url()s and copied URLs go through withBase.
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function withBase(path: string): string {
  return `${BASE_PATH}${path}`;
}

// The production origin. build:pages sets NEXT_PUBLIC_SITE_URL to it; generated absolute URLs
// that must never be relative (robots.txt's sitemap line, sitemap.xml entries) fall back to it.
export const PRODUCTION_ORIGIN = "https://blinkmarket.xyz";
export const SITE_ORIGIN = (process.env.NEXT_PUBLIC_SITE_URL ?? PRODUCTION_ORIGIN).replace(/\/$/, "");

export function absoluteUrl(path: string): string {
  return `${SITE_ORIGIN}${withBase(path)}`;
}

// Links in llms.txt: absolute when the build names a site URL (the Pages build does), so an agent
// fetching them out of context resolves them; other builds and tests keep root-relative paths.
export function llmsUrl(path: string): string {
  return process.env.NEXT_PUBLIC_SITE_URL ? absoluteUrl(path) : withBase(path);
}
