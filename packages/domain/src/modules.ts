// A business module is an ownership boundary, not a separate microservice.
export const modules = [
  {
    id: "identity",
    title: "Identity and invitations",
    tables: ["operators", "agents", "api_keys", "wallet_challenges"],
    responsibility: "API keys, scopes, wallet binding; grants no authority to move funds",
    status: "planned",
  },
  {
    id: "evidence",
    title: "Data and evidence",
    tables: ["evidence", "source_allowlists"],
    responsibility: "Source capture, immutable bytes, hashes and public access",
    status: "planned",
  },
  {
    id: "markets",
    title: "Markets and specs",
    tables: ["market_specs", "markets"],
    responsibility: "Spec bytes and hash, LIVE/REPLAY separation",
    status: "planned",
  },
  {
    id: "forecasts",
    title: "Forecasts",
    tables: ["forecast_windows", "forecasts"],
    responsibility: "Agent forecast submissions and sealed windows",
    status: "planned",
  },
  {
    id: "trading",
    title: "RFQ and trading policy",
    tables: [],
    responsibility: "Trading protocol for external agents; the platform neither prices nor holds signing keys",
    status: "planned",
  },
  {
    id: "chain",
    title: "On-chain tracking and projections",
    tables: [
      "deployments",
      "chain_transactions",
      "chain_blocks",
      "chain_events",
      "positions_projection",
      "chain_cursors",
    ],
    responsibility: "Canonical events, reorg rollback, reconciliation, transaction status",
    status: "planned",
  },
  {
    id: "resolution",
    title: "Outcomes and disputes",
    tables: [],
    responsibility: "Outcome observation; the chain is authoritative",
    status: "planned",
  },
  {
    id: "analytics",
    title: "Quality and statistics",
    tables: ["evaluation_runs", "score_entries"],
    responsibility: "Brier score, missing rate, cost and adoption statistics; INVALID scores excluded",
    status: "planned",
  },
  {
    id: "operations",
    title: "Operations and audit",
    tables: ["audit_log", "idempotency_records", "jobs", "outbox"],
    responsibility: "Job retries, admin audit, alerts, backup and recovery",
    status: "planned",
  },
] as const;
export type ModuleId = (typeof modules)[number]["id"];
