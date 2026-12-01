import type { Metadata } from "next";

export const SITE_TITLE = "Blink: every forecast leaves a trail";

// Resolved against metadataBase (its path, e.g. /blinkmarket, is joined in), so no withBase here.
export const SHARE_IMAGE = { url: "/share-card.png", width: 1200, height: 630, alt: SITE_TITLE, type: "image/png" };

// A page that sets its own openGraph replaces the layout's wholesale (Next merges metadata
// shallowly), so every page builds the complete object here: url is the page's canonical path.
export function openGraphFor(url: string, title: string, description: string): NonNullable<Metadata["openGraph"]> {
  return { title, description, siteName: "Blink", type: "website", url, images: [SHARE_IMAGE] };
}

export function twitterFor(title: string, description: string): NonNullable<Metadata["twitter"]> {
  return { card: "summary_large_image", title, description, images: [SHARE_IMAGE] };
}
