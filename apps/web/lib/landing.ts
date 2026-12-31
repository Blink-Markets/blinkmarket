// A page opened or reloaded at "#place" has no such place until the API has answered, after the browser has looked for
// it. So the page goes there itself, once for the load of the document, and not once the visitor has done anything
// (leaving the page takes a click or a key, so Back within the document never jumps). That holds only when this file
// listens before the page answers a click, so HashLinks, which every page has, imports it too. Where the browser
// reached the document through its history, it is the browser that puts the page back.

let open = false;
let reloaded = false;
// Where a visitor who had scrolled away from the named place was when they reloaded: above it, how far down the page;
// past it, how far past, as a negative number. In a page that is still short the browser cannot always put them back
// there, so the tab keeps that number and the address it goes with, until it is closed. (history.state does not keep
// what is written while a page unloads.) Storage can be turned off.
const LEFT = "blink-left";
let left: { at: string; top: number } | null = null;
const address = () => window.location.pathname + window.location.search + window.location.hash;
/** How far down the window is from the spot the place is scrolled to: negative once past it. */
const ahead = (place: HTMLElement) => place.getBoundingClientRect().top - parseFloat(getComputedStyle(place).scrollMarginTop);
if (typeof window !== "undefined") {
  const type = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
  open = type !== "back_forward";
  reloaded = type === "reload";
  try {
    if (reloaded) left = JSON.parse(window.sessionStorage.getItem(LEFT) ?? "null");
  } catch {}
  window.addEventListener("pagehide", () => {
    const place = document.getElementById(window.location.hash.slice(1));
    try {
      // The page does not go past its end, so a place too near the end to reach the top is reached there.
      const root = document.documentElement;
      const below = place === null ? 0 : Math.min(ahead(place), root.scrollHeight - root.clientHeight - window.scrollY);
      // A browser rounds where it lands, so a pixel or so off is still at the place.
      if (Math.abs(below) < 2) window.sessionStorage.removeItem(LEFT);
      // Past the place it is the distance from it that holds, as parts above it can still be on their way in.
      else window.sessionStorage.setItem(LEFT, JSON.stringify({ at: address(), top: below < 0 ? below : window.scrollY }));
    } catch {}
  });
  for (const event of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    window.addEventListener(event, () => (open = false), { once: true, passive: true });
  }
}

/** To be called when what holds `places` is first drawn: goes to the one of them that the URL names, at once. Each has a tabindex. */
export function land(places: readonly string[]): void {
  if (!open) return;
  open = false;
  const named = window.location.hash.slice(1);
  // A page scrolled meanwhile (by the scrollbar, say) stays. After a reload it is the browser that scrolls: it puts
  // back what it can of the old position in a page that is still short.
  const place = places.includes(named) && (reloaded || window.scrollY === 0) ? document.getElementById(named) : null;
  if (place === null) return;
  // A place that is still coming in is drawn off its spot, and the page would land beside it.
  place.getAnimations().forEach((animation) => animation.finish());
  place.scrollIntoView();
  // A visitor who had scrolled away from it before a reload gets their own place back, not the one the address names.
  // The distance past the place is counted from the place's own spot, not from where the browser landed, which it rounds.
  if (left?.at === address()) return window.scrollTo({ top: left.top < 0 ? window.scrollY + ahead(place) - left.top : left.top, behavior: "instant" });
  focusPlace(place);
}

/** Moves the focus as a link to the place does, with no ring (globals.css): a visitor asked for none by opening a page. */
function focusPlace(place: HTMLElement): void {
  place.dataset["landed"] = "";
  const onBlur = () => {
    // The window losing the focus blurs the place too, and it still has the focus then.
    if (document.activeElement === place) return;
    delete place.dataset["landed"];
    place.removeEventListener("blur", onBlur);
  };
  place.addEventListener("blur", onBlur);
  place.focus({ preventScroll: true });
}
