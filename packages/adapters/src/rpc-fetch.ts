/**
 * `fetch` for viem's `http` transport, ended by `signal` at any point of the call. The transport's own timer
 * stops at the headers, so a node that stops halfway through the body would keep the call open: pass the
 * transport `timeout: 0` with this. `signal` is asked for once per call.
 */
export const fetchUntil =
  (signal: () => AbortSignal): typeof fetch =>
  (input, init) =>
    fetch(input, { ...init, signal: signal() });
