"use client";

import { useLayoutEffect } from "react";
import { usePathname } from "next/navigation";

// Back and Forward between pages of the site draw the page that returns inside the popstate event, and then the
// browser puts the scroll position back. Firefox does so against the layout it last computed, that of the page being
// left: a place further down than that page reaches is cut short, and scroll anchoring then follows the footer to
// the end of the page that returns. Laying the new page out in the commit that draws it gives the restore its height.
export function LayOutNewPage() {
  const path = usePathname();
  useLayoutEffect(() => {
    // Reading a height lays the page out.
    void document.documentElement.scrollHeight;
  }, [path]);
  return null;
}
