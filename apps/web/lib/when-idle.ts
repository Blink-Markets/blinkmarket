import { useLayoutEffect } from "react";

/** Safari has no requestIdleCallback: there, this long after the load. */
const LATER_MS = 200;

/** How many parts of the page wait for their data, and what waits for them. */
let reading = 0;
const waiting = new Set<() => void>();

/** Lets what waits look again, unless a part still reads. */
function wake(): void {
  if (reading > 0) return;
  const ready = [...waiting];
  waiting.clear();
  for (const wait of ready) wait();
}

/**
 * Says that a part of the page waits for its data. What whenIdle runs waits too, and so does not slow that down. A part
 * in a Suspense boundary starts after the rest of the page, so its fallback carries `data-reading` until then. The layout
 * effect runs in the same step that removes the fallback: nothing can look in between.
 */
export function useReading(on: boolean): void {
  useLayoutEffect(() => {
    if (!on) return wake();
    reading += 1;
    return () => {
      reading -= 1;
      wake();
    };
  }, [on]);
}

/** Runs `task` once the page has loaded, with its images on screen and its data, and the browser is idle. Returns what cancels it. */
export function whenIdle(task: () => void): () => void {
  let cancel = () => window.removeEventListener("load", wait);
  function attempt() {
    if (reading === 0 && document.querySelector("[data-reading]") === null) return task();
    waiting.add(wait);
    cancel = () => waiting.delete(wait);
  }
  function wait() {
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(attempt);
      cancel = () => window.cancelIdleCallback(id);
    } else {
      const id = window.setTimeout(attempt, LATER_MS);
      cancel = () => window.clearTimeout(id);
    }
  }
  if (document.readyState === "complete") wait();
  else window.addEventListener("load", wait, { once: true });
  return () => cancel();
}
