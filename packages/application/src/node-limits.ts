import { IdentityError } from "./identity.js";

/** Counts one use of `key`; a refusal says when the next one can be accepted. */
export interface RequestLimiter {
  take(
    key: string,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number };
}
/** How often a caller may make the API ask the chain's node: per API key and per client IP. */
export interface NodeLimits {
  perKey: RequestLimiter;
  perIp: RequestLimiter;
}

/**
 * Charges one request that is about to ask the node; over a limit it is 429 and the node is not asked.
 * The key is charged first and stops the request, so one key over its limit cannot use up the
 * allowance of the other clients behind its IP.
 */
export function requireAllowance(
  limits: NodeLimits,
  caller: { keyId: string; ip: string },
) {
  const byKey = limits.perKey.take(caller.keyId);
  const taken = byKey.allowed ? limits.perIp.take(caller.ip) : byKey;
  if (!taken.allowed)
    throw new IdentityError(429, "RATE_LIMITED", {
      retryable: true,
      retryAfterSeconds: taken.retryAfterSeconds,
    });
}
