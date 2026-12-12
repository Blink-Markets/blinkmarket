# SQL migrations

The runner (`pnpm db:migrate`, `packages/adapters/src/migrations.ts`) applies each file once, in order, inside a transaction, and records its SHA-256. `checksums.json` pins every shipped file: never edit one, add a new migration. The table inventory is in [Data model](../../../docs/DATA_MODEL.md).

```sh
DATABASE_URL=postgresql://blink:local-only@127.0.0.1:5432/blink pnpm db:migrate
```

There is no default connection. Use a migration account that can create schemas and roles. Runtime users get their own logins and are granted the matching NOLOGIN group role; they never share the migration account. No production database exists, so retired tables were dropped, not archived.

`pnpm test:postgres` runs serially because historical migrations create cluster-wide roles that 0025 drops. A single-session PGlite test (`pnpm test`) is not evidence of behaviour under real concurrent connections.
