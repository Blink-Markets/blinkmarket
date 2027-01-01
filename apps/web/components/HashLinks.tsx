"use client";

import { useEffect } from "react";
// For its listeners, which have to be there when the page first answers a click: this component is on every page.
import "../lib/landing.ts";

// A link to a place on the page itself, followed by the browser alone, makes a history entry the router knows
// nothing about: Back to it from another page changes the address and leaves that other page on screen. So
// every such link, the ones in the docs' HTML included, is followed here: history.pushState is taken in by the
// router, and the page scrolls and moves the focus as the browser would.
export function HashLinks() {
  useEffect(() => {
    function onClick(event: MouseEvent) {
      // A click for a new tab or window, or one that something else has handled, is left alone.
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target !== "" || link.hasAttribute("download")) return;
      const url = new URL(link.href);
      const here = window.location;
      if (url.hash === "" || url.origin !== here.origin || url.pathname !== here.pathname || url.search !== here.search) return;
      const place = document.getElementById(url.hash.slice(1));
      if (place === null) return;
      event.preventDefault();
      // The same place again adds no entry.
      if (url.hash !== here.hash) window.history.pushState(null, "", url.hash);
      // A link may ask for a smooth scroll, which is given only where no less motion is asked for.
      const smooth = link.hasAttribute("data-smooth") && window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
      place.scrollIntoView(smooth ? { behavior: "smooth" } : undefined);
      if (!place.hasAttribute("tabindex")) place.setAttribute("tabindex", "-1");
      place.focus({ preventScroll: true });
    }
    // On the window: after every handler React has on the document.
    window.addEventListener("click", onClick);
    return () => window.removeEventListener("click", onClick);
  }, []);
  return null;
}
