import type {ModuleId} from "@blink/domain";
export const routes = [
  { method: "GET", path: "/v1/admin/pause", module: "trading", access: "admin", summary: "Indexed pause state and health diagnostics" },
  { method: "GET", path: "/v1/admin/jobs", module: "operations", access: "admin", summary: "Safe job status metadata" },
  { method: "GET", path: "/v1/admin/metrics", module: "analytics", access: "admin", summary: "Execution latency, status counts and gas ledger" },

  {
    "method": "POST",
    "path": "/v1/auth/wallet-challenges",
    "module": "identity",
    "access": "public",
    "summary": "Create a wallet proof challenge"
  },
  {
    "method": "POST",
    "path": "/v1/auth/wallet-verifications",
    "module": "identity",
    "access": "public",
    "summary": "Verify a wallet and issue or revoke an API key"
  },
  {
    "method": "GET",
    "path": "/v1/deployment",
    "module": "markets",
    "access": "public",
    "summary": "Current protocol deployment manifest"
  },
  {
    "method": "GET",
    "path": "/v1/markets",
    "module": "markets",
    "access": "public",
    "summary": "Markets with their spec parse result"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id",
    "module": "markets",
    "access": "public",
    "summary": "Market, spec parse result and proposal"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/spec",
    "module": "markets",
    "access": "public",
    "summary": "Exact spec bytes"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/disputes",
    "module": "resolution",
    "access": "public",
    "summary": "A market's disputes"
  },
  {
    "method": "GET",
    "path": "/v1/disputes/:id",
    "module": "resolution",
    "access": "public",
    "summary": "A dispute with rounds and revealed votes"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/fees",
    "module": "resolution",
    "access": "public",
    "summary": "Recomputed fee split"
  },
  {
    "method": "GET",
    "path": "/v1/accounts/:address",
    "module": "chain",
    "access": "public",
    "summary": "Roles, credit and juror state"
  },
  {
    "method": "GET",
    "path": "/v1/templates",
    "module": "markets",
    "access": "public",
    "summary": "Registered question templates"
  },
  {
    "method": "POST",
    "path": "/v1/content",
    "module": "evidence",
    "access": "content:write",
    "summary": "Upload hash-addressed bytes"
  },
  {
    "method": "GET",
    "path": "/v1/content/:hash",
    "module": "evidence",
    "access": "public",
    "summary": "Exact stored bytes by keccak256"
  },
  {
    "method": "POST",
    "path": "/v1/suggestions",
    "module": "markets",
    "access": "public",
    "summary": "Submit a human market suggestion"
  },
  {
    "method": "GET",
    "path": "/v1/suggestions",
    "module": "markets",
    "access": "public",
    "summary": "Suggestion queue"
  },
  {
    "method": "GET",
    "path": "/v1/suggestions/:id",
    "module": "markets",
    "access": "public",
    "summary": "One suggestion"
  },
  {
    "method": "POST",
    "path": "/v1/suggestions/:id/claims",
    "module": "markets",
    "access": "suggestion:claim",
    "summary": "Creator claims a suggestion"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/forecast-windows",
    "module": "forecasts",
    "access": "public",
    "summary": "Forecast windows with their schedule and roots"
  },
  {
    "method": "POST",
    "path": "/v1/markets/:id/forecasts",
    "module": "forecasts",
    "access": "forecast:write",
    "summary": "Submit a signed forecast"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/forecasts",
    "module": "forecasts",
    "access": "public; own before deadline",
    "summary": "A window's signed answers, sealed until its deadline"
  },
  {
    "method": "POST",
    "path": "/v1/forecasts/:id/withdrawal",
    "module": "forecasts",
    "access": "forecast:write",
    "summary": "Withdraw one's own answer before the deadline"
  },
  {
    "method": "GET",
    "path": "/v1/forecast-windows/:id",
    "module": "forecasts",
    "access": "public",
    "summary": "Window root, leaves and anchor record"
  },
  {
    "method": "GET",
    "path": "/v1/forecast-windows/:id/proof",
    "module": "forecasts",
    "access": "public",
    "summary": "Merkle proof of a leaf"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/consensus",
    "module": "forecasts",
    "access": "public",
    "summary": "Credit-weighted consensus per closed window"
  },
  {
    "method": "GET",
    "path": "/v1/markets/:id/freshness",
    "module": "forecasts",
    "access": "public",
    "summary": "How fresh a market's forecasts are, with what forecasters reported as changed"
  },
  {
    "method": "GET",
    "path": "/v1/markets/freshness",
    "module": "forecasts",
    "access": "public",
    "summary": "The freshness level of up to 20 markets at once"
  },
  {
    "method": "GET",
    "path": "/v1/forecasters",
    "module": "forecasts",
    "access": "public",
    "summary": "Forecasters by credit weight"
  },
  {
    "method": "GET",
    "path": "/v1/forecasters/:address",
    "module": "forecasts",
    "access": "public",
    "summary": "One forecaster's credit"
  },
  {
    "method": "POST",
    "path": "/v1/rfqs",
    "module": "trading",
    "access": "rfq:write",
    "summary": "Taker posts an RFQ for the relay to forward to makers"
  },
  {
    "method": "GET",
    "path": "/v1/rfqs",
    "module": "trading",
    "access": "rfq:write",
    "summary": "Makers read the open RFQs"
  },
  {
    "method": "POST",
    "path": "/v1/rfqs/:id/quotes",
    "module": "trading",
    "access": "rfq:write",
    "summary": "Maker posts a signed quote for an RFQ"
  },
  {
    "method": "GET",
    "path": "/v1/rfqs/:id/quotes",
    "module": "trading",
    "access": "rfq:write",
    "summary": "The RFQ's taker reads its quotes, unchanged"
  },
  {
    "method": "GET",
    "path": "/v1/makers/:address/stats",
    "module": "trading",
    "access": "public",
    "summary": "Informational maker relay statistics"
  },
  {
    "method": "POST",
    "path": "/v1/transactions",
    "module": "chain",
    "access": "key",
    "summary": "Register a transaction hash for tracking"
  },
  {
    "method": "GET",
    "path": "/v1/transactions/:txHash",
    "module": "chain",
    "access": "public",
    "summary": "Canonical receipt status"
  },
  {
    "method": "GET",
    "path": "/v1/accounts/:address/positions",
    "module": "chain",
    "access": "public",
    "summary": "Positions projection"
  },
  {
    "method": "GET",
    "path": "/v1/accounts/:address/fills",
    "module": "chain",
    "access": "public",
    "summary": "An account's fills, as taker or maker"
  },
  {
    "method": "GET",
    "path": "/v1/metrics",
    "module": "analytics",
    "access": "public",
    "summary": "Per-mode quality and usage statistics"
  }
] as const satisfies readonly {method: "GET" | "POST"; path: string; module: ModuleId; access: string; summary: string}[];
