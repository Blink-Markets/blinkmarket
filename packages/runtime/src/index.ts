import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

const ROLE_KEY_NAME = /PRIVATE_KEY|MNEMONIC|KEY_FILE|SEED/i;
const BARE_KEY_VALUE = /^0x[0-9a-fA-F]{64}$/;

/**
 * The platform (API, indexer, worker) holds no role key. A process refuses to start when its
 * environment names one (a PRIVATE_KEY, MNEMONIC, KEY_FILE or SEED variable) or holds a bare 32-byte
 * hex value under any name. The error names the variable, never its value.
 */
export function assertNoRoleKeys(
  env: Record<string, string | undefined>,
): void {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (ROLE_KEY_NAME.test(name) || BARE_KEY_VALUE.test(value))
      throw Object.assign(new Error("PLATFORM_ROLE_KEY_FORBIDDEN"), {
        variable: name,
      });
  }
}

// The one answer to a request that failed before or outside a route's own handling: the API's error
// envelope. It takes the status from the error and never repeats the error's text, which can hold
// what the client sent.
function answerError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const status =
    typeof error === "object" && error !== null && "statusCode" in error
      ? error.statusCode
      : undefined;
  const code =
    typeof status === "number" && status >= 400 && status < 500 ? status : 500;
  // A body over the route's limit: the limit is public and says what would have been accepted.
  if (code === 413) {
    reply.code(413).send({
      code: "PAYLOAD_TOO_LARGE",
      message: "PAYLOAD_TOO_LARGE",
      requestId: request.id,
      retryable: false,
      details: { limit: "body", maxBytes: request.routeOptions.bodyLimit },
    });
    return;
  }
  reply.code(code).send({
    code: code === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST",
    message: code === 500 ? "Internal server error" : "Invalid request",
    requestId: request.id,
    retryable: false,
    details: {},
  });
}

export function createService(
  name: string,
  stage = "architecture",
  // Services that have connected their business adapters report real readiness here
  // (synchronously or not); the default stays not-ready.
  ready: () => boolean | Promise<boolean> = () => false,
  // Addresses whose X-Forwarded-For is believed; an empty list trusts no header.
  options: { trustProxy?: readonly string[] } = {},
) {
  const app = Fastify({
    trustProxy: options.trustProxy?.length ? [...options.trustProxy] : false,
    bodyLimit: 65536,
    // Path parameters are checked by the route's contract, which answers a structured 400. The
    // framework's own limit (100 characters by default) would answer first with its raw 414, so it
    // is set to Node's limit for the whole request head.
    routerOptions: { maxParamLength: 16_384 },
    // A URL the router refuses (a percent escape it cannot decode) reaches neither a route nor the
    // error handler; without this the framework writes its own body.
    frameworkErrors: answerError,
    logger: { redact: ["req.headers.authorization", "req.headers.cookie"] },
  });
  app.get("/health/live", async () => ({
    service: name,
    status: "alive",
    stage,
  }));
  app.get("/health/ready", async (_request, reply) => {
    const isReady = await Promise.resolve()
      .then(ready)
      .catch(() => false);
    if (isReady)
      return reply.code(200).send({ service: name, status: "ready", stage });
    return reply.code(503).send({
      service: name,
      status: "not-ready",
      reason: "Business adapters are not connected",
    });
  });
  app.setErrorHandler(answerError);
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({
      code: "NOT_FOUND",
      message: "Route not found",
      requestId: request.id,
      retryable: false,
      details: {},
    }),
  );
  return app;
}
export async function startService(
  app: ReturnType<typeof createService>,
  port: number,
  host = "127.0.0.1",
) {
  await app.listen({ port, host });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void app.close().catch(() => {
        process.exitCode = 1;
      });
    });
  }
}
