import type { createService } from "@blink/runtime";
import type { HttpContract } from "@blink/schemas";

type App = ReturnType<typeof createService>;

// The paths a browser on another origin may read: the GET contracts that need no key. This is its own
// set, not the public read limit's, which also covers the health routes (those get no CORS header).
export function corsPaths(contracts: readonly HttpContract[]): Set<string> {
  return new Set(
    contracts
      .filter((c) => c.method === "GET" && c.access.startsWith("public"))
      .map((c) => c.path),
  );
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Lets the listed origins read the public routes from a browser. Exact origins only, never `*`, and
// never credentials: the site holds no key and sends no cookie. Every response of an eligible route
// says `Vary: Origin`; only an allowed origin is echoed back, so a request without an Origin header
// (any non-browser client) is served as before. Call this before the rate-limit hook is added, so a
// 429 carries the headers, and before the routes are registered.
export function installCors(
  app: App,
  options: { origins: readonly string[]; paths: ReadonlySet<string> },
): void {
  const allowed = new Set(options.origins);
  const eligible = (request: {
    method: string;
    routeOptions: { url?: string | undefined };
  }) =>
    READ_METHODS.has(request.method) &&
    options.paths.has(request.routeOptions.url ?? "");
  const addVary = (reply: {
    getHeader(name: string): unknown;
    header(name: string, value: string): unknown;
  }) => {
    const current = reply.getHeader("vary");
    const text = Array.isArray(current)
      ? current.join(", ")
      : String(current ?? "");
    const present = text.split(",").map((value) => value.trim().toLowerCase());
    if (present.includes("origin") || present.includes("*")) return;
    reply.header("Vary", text === "" ? "Origin" : `${text}, Origin`);
  };
  app.addHook("onRequest", async (request, reply) => {
    if (!eligible(request)) return;
    addVary(reply);
    const origin = request.headers.origin;
    if (typeof origin === "string" && allowed.has(origin)) {
      reply.header("Access-Control-Allow-Origin", origin);
      reply.header("Access-Control-Expose-Headers", "Retry-After");
    }
  });
  // A route handler may set its own Vary header later; keep Origin in it.
  app.addHook("onSend", async (request, reply, payload) => {
    if (eligible(request)) addVary(reply);
    return payload;
  });
  // A browser sends a preflight only for a header outside the safe list, which the public reader never
  // uses. If one arrives, answer it without Allow-Headers: the browser then refuses the real request.
  for (const path of options.paths)
    app.options(path, async (_request, reply) => {
      reply.header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      reply.header("Access-Control-Max-Age", "600");
      return reply.code(204).send();
    });
}
