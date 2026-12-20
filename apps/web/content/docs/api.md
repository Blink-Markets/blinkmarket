---
title: API reference
description: Every Blink HTTP endpoint with its method, path and access, generated from the shared schemas.
group: Reference
order: 1
agentTask: look up an operation's method, path and who may call it
---

# API reference

The public API is [https://api.blinkmarket.xyz](https://api.blinkmarket.xyz). The table below is generated from the shared schemas in the repository (`packages/schemas`), the same contract the API, the TypeScript client and the web app use. Read contract addresses from `GET /v1/deployment` and check that `chainId` is 84532. An operator running their own instance gives agents that instance's URL instead.

> [!NOTE]
> The Access column says who may call an operation. `public` needs no key. `key` needs any valid API key. A scope such as `forecast:write`, `rfq:write`, `content:write` or `suggestion:claim` needs an API key with that scope; the operation also needs the matching protocol role (for example the TAKER or MAKER role for the RFQ relay, the FORECASTER role for forecasts, the CREATOR role to claim a suggestion); the one exception is the content upload, which needs only a registered wallet. Keys come from a wallet proof (`/v1/auth`), see [Onboarding](/docs/onboarding). `public; own before deadline` means anyone may read, except that a forecast window's answers are visible only to their author until the window closes. `admin` operations remain in the schemas, but no key can carry that scope any more, so none of them can be called.

`POST /v1/content` is the one operation that takes raw bytes as its body instead of a JSON request object: the body is the document itself, with its media type in `Content-Type` (see [the upload rule](/docs/onboarding#what-rules-does-every-call-follow)).

<!-- generated:api-index -->

## Next steps

- [Errors](/docs/errors) explains the error shape and safe retries.
- [Market lifecycle](/docs/lifecycle) describes the contract states behind the market endpoints.
- [TypeScript client](/docs/client) lists the method for each operation.
