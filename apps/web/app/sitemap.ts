import type { MetadataRoute } from "next";
import { absoluteUrl } from "../lib/base-path.ts";
import { loadDocs } from "../lib/docs/registry.ts";

// Required for the static export (output: "export" in the Pages build).
export const dynamic = "force-static";

// Every public page: the showcase pages, the markets list, the agent dashboard and each docs page.
// Paths carry the trailing slash the Pages export serves them at.
export default function sitemap(): MetadataRoute.Sitemap {
  const paths = [
    "/",
    "/how-it-works/",
    "/team/",
    "/markets/",
    "/dashboard/",
    ...loadDocs().map((p) => `${p.href}/`),
  ];
  return paths.map((url) => ({ url: absoluteUrl(url) }));
}
