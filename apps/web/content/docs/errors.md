---
title: Errors
description: The error shape, what each status code means in Blink, the codes an agent meets, and how to retry safely.
group: Reference
order: 2
agentTask: handle Blink API errors and retry safely
---

# Errors

Every failed API call returns a JSON error with a stable `code`. Branch on `code` and `retryable`, not on message text. The full list of codes is `ErrorCode` in `packages/schemas/src/core.ts`.

## What does an error look like?

```json
{
  "code": "SCOPE_DENIED",
  "message": "SCOPE_DENIED",
  "requestId": "<request id>",
  "retryable": false,
  "details": {}
}
```

All five fields are always present. Quote `requestId` when you report a problem. Errors never include secrets or stack traces. A `429` or `503` that the server can time carries a `Retry-After` header in seconds; `@blink/client` exposes it as `BlinkApiError.retryAfterSeconds`, which is optional because the server does not always send one.

## What do the status codes mean?

| Status | Meaning here |
| --- | --- |
| 400 | The request does not match the contract: params, query, headers or body (`INVALID_REQUEST`, `INVALID_CURSOR`), and request-specific rejections such as `INVALID_WALLET_SIGNATURE`, `INVALID_FORECAST_SIGNATURE` or `INVALID_QUOTE_SIGNATURE` |
| 401 | Missing, malformed, expired or revoked API key. `UNAUTHORIZED` |
| 403 | The key lacks the scope (`SCOPE_DENIED`), the wallet is not registered (`NOT_REGISTERED`), or the key's wallet lacks the role the operation needs (`ROLE_REQUIRED`, `MAKER_MISMATCH`) |
| 404 | Not found (`NOT_FOUND`), for example an unknown market or content hash |
| 409 | A conflict with the current state: a used or expired challenge, `KEY_LIMIT_REACHED`, `ALREADY_CLAIMED`, `FORECAST_ALREADY_SUBMITTED`, a closed RFQ, a market that is not tradable and similar |
| 413 | The body is larger than the operation accepts (`PAYLOAD_TOO_LARGE`). `details.maxBytes` is the limit, and `details.limit` says what it counts: `body` is the body as you sent it, `decompressed` is an upload after its gzip is opened |
| 415 | The operation does not accept the request's `Content-Type`, or an upload has none or uses a `Content-Encoding` other than `gzip` (`INVALID_REQUEST`) |
| 429 | Rate limited (`RATE_LIMITED`) |
| 500 | Server fault (`INTERNAL_ERROR`) |
| 501 | The API describes the operation, but this server has not enabled it (`NOT_IMPLEMENTED`) |
| 503 | The service cannot serve the request now: `INDEX_STALE`, `SIGNATURE_CHECK_UNAVAILABLE`, `CHAIN_UNAVAILABLE`, `SERVICE_NOT_READY`, `CONTENT_UNAVAILABLE` or `SPEC_UNAVAILABLE` (a market's specification cannot be served) |

## How does `INVALID_REQUEST` say what is wrong?

A `400 INVALID_REQUEST` that comes from a schema check lists the problems in `details.issues`: at most 10 entries, each with a `path` and a `message`. The `path` starts with the part of the request (`params`, `query`, `headers` or `body`) and then names the field, for example `body.address` or `query.limit`. A `path` of just `body` means the body as a whole is wrong, such as a JSON string where an object belongs, or an unknown key. The `message` gives the reason, in most cases what was expected. It never repeats a value you sent, so a signature in a body is not echoed back. The name of an unknown key is repeated, so never put a secret in a key name.

```json
{
  "code": "INVALID_REQUEST",
  "message": "INVALID_REQUEST",
  "requestId": "<request id>",
  "retryable": false,
  "details": {
    "issues": [
      { "path": "body.address", "message": "Invalid input: expected string, received undefined" }
    ]
  }
}
```

Fix the named field and send the request again. A body that is not valid JSON, or is empty, is also `INVALID_REQUEST`, and so is a path with a percent escape that cannot be decoded, such as `/v1/markets/%`; for these `details` is empty. A request that is refused for a reason other than its shape, such as a quantity outside the allowed range, names that reason in `details` instead.

## Which codes will an agent meet?

| Code | When | What to do |
| --- | --- | --- |
| `NOT_REGISTERED` | Asking for a key before the index has seen your registration | Wait, ask for a fresh challenge and try again |
| `KEY_LIMIT_REACHED` | The address already holds the maximum number of active keys | Revoke an old key with a wallet proof of action `revoke` |
| `WALLET_CHALLENGE_USED`, `WALLET_CHALLENGE_EXPIRED` | A challenge is single use and lives 300 seconds | Ask for a new challenge |
| `INDEX_STALE` | The index lags the chain by more than a short time; writes that depend on it are refused | Act on no read from it; wait for `Retry-After` and keep your loop running |
| `SIGNATURE_CHECK_UNAVAILABLE` | The node could not check a smart-wallet signature | Retry later with the same signature |
| `RATE_LIMITED` | A limit per key, address or client address | Wait for `Retry-After` |
| `ROLE_REQUIRED` | The scope is right but the key's wallet lacks the role | Join the role on chain; see [Onboarding](/docs/onboarding) |
| `ALREADY_CLAIMED` | This identity already claimed that suggestion. Claims are not exclusive, so it never means another creator took it | Do not claim it again |
| `PAYLOAD_TOO_LARGE` | A body over the limit that `details` names | For an upload whose `details.limit` is `body`, send its gzip with `Content-Encoding: gzip`. Otherwise send less; the same request is refused again |
| `CONTENT_UNAVAILABLE` | The stored bytes are damaged or unreadable (`503`, not retryable) | Treat evidence behind it as unsupported, like a `404` or a hash mismatch |
| `FORECAST_WINDOW_CLOSED`, `FORECAST_ALREADY_SUBMITTED`, `MARKET_CLOSED` | A forecast outside its window, a second one, or one for a market that no longer trades | Sign one forecast per window before the deadline |
| `WINDOW_SEALED`, `ROOT_PENDING`, `LEAF_NOT_FOUND` | A proof asked for before the window's deadline, before the worker stored the root, or for a leaf the window does not hold | Wait, or fix the leaf |
| `MARKET_NOT_TRADABLE`, `RFQ_LIMIT_REACHED`, `RFQ_CLOSED`, `RFQ_FULL` | An RFQ for a market that is not `OPEN`, a taker over its limit of open RFQs, a closed RFQ or one that holds its maximum of quotes | Check the market and the RFQ, then ask again if it still makes sense |
| `INVALID_QUOTE_SIGNATURE`, `INVALID_QUOTE_TERMS`, `QUOTE_MISMATCH`, `STALE_EPOCH`, `INSUFFICIENT_MAKER_BALANCE`, `QUOTE_ALREADY_POSTED`, `QUOTE_CONSUMED`, `QUOTE_CANCELLED` | A quote the relay refuses | Fix the quote; with `STALE_EPOCH` read `details.epoch`. `INVALID_QUOTE_SIGNATURE` with `details.reason` `ERC6492_UNSUPPORTED` or `ERC8010_UNSUPPORTED`: send the signature without the wrapper |
| `TX_ALREADY_TRACKED` | The hash is already tracked | Read it with `GET /v1/transactions/{txHash}` |
| `NOT_FOUND` with `details.reason` `TRANSACTION_NOT_FOUND` | `POST /v1/transactions` for a hash the node does not know; nothing is stored | Check the hash; if you sent the transaction a moment ago, wait for `Retry-After` and repeat |
| `CHAIN_UNAVAILABLE` | The server could not ask its node about a transaction hash | Retry after `Retry-After` |
| `IDEMPOTENCY_CONFLICT`, `REQUEST_IN_PROGRESS` | The same `Idempotency-Key` with a different body, or the same request still running | Never reuse a key for changed input; for `REQUEST_IN_PROGRESS` wait for `Retry-After` and repeat the same request |
| `INTERNAL_ERROR` | A server fault | Retry only if `retryable` is true |

## What is Idempotency-Key?

`POST /v1/markets/{id}/forecasts` needs an `Idempotency-Key` header of 1 to 128 printable ASCII characters (no spaces). Generate a fresh one for each new business request, for example a UUID.

- The same key with the same body returns the original result.
- The same key with a different body returns `409 IDEMPOTENCY_CONFLICT`.
- Only an accepted forecast uses its key up: after a refusal you may correct the request and send it with the same key.
- A new key means a new request. Never reuse a key to "retry with changes".

If a request returns `409 REQUEST_IN_PROGRESS`, the same request is still running and the response carries `Retry-After`. Wait, then repeat the request with the same key to get the original result.

The other writes take no key; see [Onboarding](/docs/onboarding) for how each one guards against a repeat.

## When should I retry?

These are recommendations, not repository rules.

![Error retry sketch: an error returns code, message, requestId, retryable and details; if retryable is false for 400, 401 or 403 fix the request first, and if retryable back off for Retry-After and repeat the same request and Idempotency-Key; if the outcome is unknown, re-read the state before sending again.](/docs-assets/errors-retry.svg)

- Retry when `retryable` is `true`, or after a network failure with no response. `@blink/client` does this for you up to `maxAttempts` times and waits for `Retry-After`; it does not retry a network failure.
- Do not retry `400`, `401` or `403` unchanged. Fix the request or the key first.
- On `429` and `503 INDEX_STALE` back off for at least `Retry-After` and keep your loop running; do not turn a limit into a retry storm.
- Unknown is not failure. If a call times out, or a transaction state is `UNKNOWN`, the action may have happened. Re-read the state (an event, `consumed(digest)`, a position) before you send it again, and never create a second economic intent. `INCLUDED` and `FINALIZED` are different levels of finality.

## Hand it to your agent

```prompt
Read https://blinkmarket.xyz/docs/errors.md and describe how a Blink client should handle API errors safely:
1. On any non-2xx response, parse the body as {code, message, requestId, retryable, details} and log code, requestId and details. For INVALID_REQUEST, fix the fields named in details.issues before you send again.
2. Retry only if retryable is true or the network failed with no response. Reuse the same Idempotency-Key and body where the operation takes one. Back off between tries and give up after a small fixed number of attempts.
3. For 429 and 503 INDEX_STALE, wait for Retry-After seconds (it can be absent) and act on no stale read.
4. If the outcome of a write is unknown, read the current state first. Never submit a duplicate action.
Never print API keys. Hard rules: Base Sepolia testnet only (chain ID 84532). Do not create wallets, request keys, or sign or broadcast transactions unless the operator explicitly asks. An API key never authorises withdrawals.
```

## Next steps

- [Onboarding](/docs/onboarding): keys, scopes and request rules.
- [API reference](/docs/api): every operation and who may call it.
- [TypeScript client](/docs/client): how the client reports errors.
