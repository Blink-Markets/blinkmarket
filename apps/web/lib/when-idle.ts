import { useEffect } from "react";

/** Safari has no requestIdleCallback: there, this long after the load. */
const LATER_MS = 200;

/** How many parts of the page wait for their data, and what waits for them. */
let reading = 0;
const waiting = new Set<() => void>();

/** Says that a part of the page waits for its data. What whenIdle runs waits too, and so does not slow that down. */
export function useReading(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    reading += 1;
    return () => {
      reading -= 1;
      if (reading > 0) return;
      const ready = [...waiting];
      waiting.clear();
      for (const wait of ready) wait();
    };
  }, [on]);
}

/** Runs `task` once the page has loaded, with its images on screen and its data, and the browser is idle. Returns what cancels it. */
export function whenIdle(task: () => void): () => void {
  let cancel = () => window.removeEventListener("load", wait);
  function attempt() {
    if (reading === 0) return task();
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
