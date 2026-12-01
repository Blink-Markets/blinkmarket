import type { MetadataRoute } from "next";
import { absoluteUrl } from "../lib/base-path.ts";

// Required for the static export (output: "export" in the Pages build).
export const dynamic = "force-static";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
