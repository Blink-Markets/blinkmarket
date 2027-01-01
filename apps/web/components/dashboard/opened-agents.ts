import { isAddress } from "../../content/agent-view.ts";

// The agents this browser has shown, newest first, kept in its localStorage and sent nowhere. The storage can be
// blocked, full or changed by anyone with access to the browser, so every call is guarded and only addresses are taken
// from it. Each write reads the list again first, so two tabs add to one list.

const KEY = "blink-agents";
/** The five the page lists, and the one it may be showing. */
const KEPT = 6;
const listeners = new Set<() => void>();

/** The text kept, or null. */
export function storedAgents(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** The addresses of a kept text, in lower case. */
export function openedAgents(text: string | null): string[] {
  let kept: unknown;
  try {
    kept = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(kept)) return [];
  const addresses = kept.flatMap((entry) => (typeof entry === "string" && isAddress(entry) ? [entry.toLowerCase()] : []));
  return [...new Set(addresses)].slice(0, KEPT);
}

function change(write: () => void): void {
  try {
    write();
  } catch {
    // The list stays as it was.
  }
  for (const changed of listeners) changed();
}

/** `address` is one that was shown, in lower case. */
export function rememberAgent(address: string): void {
  change(() => localStorage.setItem(KEY, JSON.stringify([address, ...openedAgents(storedAgents()).filter((a) => a !== address)].slice(0, KEPT))));
}

export function forgetAgents(): void {
  change(() => localStorage.removeItem(KEY));
}

/** Calls `changed` when this tab or another may have changed the list, and when the browser restores the page whole. */
export function watchAgents(changed: () => void): () => void {
  listeners.add(changed);
  window.addEventListener("storage", changed);
  window.addEventListener("pageshow", changed);
  return () => {
    listeners.delete(changed);
    window.removeEventListener("storage", changed);
    window.removeEventListener("pageshow", changed);
  };
}
