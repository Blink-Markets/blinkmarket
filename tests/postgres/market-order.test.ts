import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { postgresProtocolReader } from "../../packages/adapters/src/protocol-index-store.ts";
import { withDatabase } from "../helpers/postgres-database.js";
import { readMarket, seedProtocolDeployment } from "../helpers/protocol-index.ts";

test("PostgreSQL lists markets newest first with ORDER BY DESC and market id below after", async () => {
  await withDatabase(async ({ owner }) => {
    await seedProtocolDeployment(owner, "d1");
    for (const [id, state] of [
      [1, "OPEN"],
      [2, "FINAL"],
      [3, "OPEN"],
      [10, "FINAL"],
    ] as const) {
      await owner.query(
        "INSERT INTO protocol.markets(deployment_id,key,data,as_of_block_hash) VALUES('d1',$1,$2,decode(repeat('11',32),'hex'))",
        [String(id), readMarket(id, { state })],
      );
    }
    const sql: string[] = [];
    const pool = {
      query(text: string, params?: unknown[]) {
        sql.push(text);
        return owner.query(text, params);
      },
    } as unknown as Pool;
    const reader = postgresProtocolReader(pool, "d1");

    const ascending = await reader.markets({ limit: 2 });
    assert.deepEqual(
      ascending.items.map((market) => market.marketId),
      ["1", "2"],
    );

    sql.length = 0;
    const first = await reader.markets({ limit: 2, order: "desc" });
    assert.deepEqual(
      first.items.map((market) => market.marketId),
      ["10", "3"],
    );
    assert.equal(first.next, "3");
    assert.match(sql.join("\n"), /ORDER BY \(data->>'marketId'\)::numeric DESC/);

    sql.length = 0;
    const rest = await reader.markets({ limit: 2, order: "desc", after: first.next! });
    assert.deepEqual(
      rest.items.map((market) => market.marketId),
      ["2", "1"],
    );
    assert.equal(rest.next, null);
    assert.match(sql.join("\n"), /\(data->>'marketId'\)::numeric\s*<\s*\$3/);

    const finals = await reader.markets({ limit: 5, order: "desc", states: ["FINAL"] });
    assert.deepEqual(
      finals.items.map((market) => market.marketId),
      ["10", "2"],
    );
  });
});
