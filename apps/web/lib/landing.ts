// A page opened or reloaded at "#place" has no such place until the API has answered, after the browser has looked for
// it. So the page goes there itself, once for the load of the document, and not once the visitor has done anything
// (leaving the page takes a click or a key, so Back within the document never jumps). Where the browser reached the
// document through its history, it is the browser that puts the page back.

let open = false;
let reloaded = false;
if (typeof window !== "undefined") {
  const type = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
  open = type !== "back_forward";
  reloaded = type === "reload";
  for (const event of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    window.addEventListener(event, () => (open = false), { once: true, passive: true });
  }
}

/** To be called when what holds `places` is first drawn: goes to the one of them that the URL names, at once. */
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
}
