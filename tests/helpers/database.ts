import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { migrate } from "../../packages/adapters/src/migrations.js";
import { identityFixture } from "./identity-fixture.js";

const roles = new Set([
  "blink_api",
  "blink_worker",
  "blink_indexer",
  "blink_deployment_admin",
]);

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

/** A new database with every migration and the test clock overlay applied. */
async function migratedDatabase() {
  const db = new PGlite();
  await migrate({
    async query(sql, params) {
      if (params) return db.query<Record<string, unknown>>(sql, params);
      return {
        rows:
          ((await db.exec(sql)).at(-1)?.rows as Record<string, unknown>[]) ??
          [],
      };
    },
  });
  await db.exec(
    await readFile(
      new URL("./test-clock-overlay.sql", import.meta.url),
      "utf8",
    ),
  );
  return db;
}

let snapshot: Promise<Blob> | undefined;
/** The data directory of one migrated database, made once per process. */
function migratedSnapshot() {
  return (snapshot ??= (async () => {
    const db = await migratedDatabase();
    try {
      return await db.dumpDataDir("none");
    } finally {
      await db.close();
    }
  })());
}

/**
 * `fromSnapshot`: load a copy of the data directory of a database this process migrated once, instead of creating and migrating a new
 * one. It is as isolated as a new one (nothing written to it reaches the snapshot or another copy) and takes about a quarter of the
 * time, for a file that needs many of them. The session starts anew, so it carries no setting that a migration may have made in its own.
 */
export async function createTestDatabase(options: { fromSnapshot?: boolean } = {}) {
  const db = options.fromSnapshot
    ? new PGlite({ loadDataDir: await migratedSnapshot() })
    : await migratedDatabase();
  // One PGlite session: serialize checkout. This is NOT a multi-connection lock test.
  let previous = Promise.resolve();
  const connect = async () => {
    const ready = previous;
    let release!: () => void;
    previous = new Promise<void>((r) => {
      release = r;
    });
    await ready;
    return {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      release,
    };
  };
  const pool = {
    connect,
    async query(sql: string, params?: unknown[]) {
      const client = await connect();
      try {
        return await client.query(sql, params);
      } finally {
        client.release();
      }
    },
  } as unknown as Pool;
  return {
    db,
    pool,
    async setRole(role: string | null) {
      if (role === null) return void (await db.exec("RESET ROLE"));
      if (!roles.has(role)) throw new Error("UNKNOWN_TEST_ROLE: " + role);
      await db.exec(`SET ROLE ${role}`);
    },
    close: () => db.close(),
  };
}

// Runs a fixture write as the schema owner, then restores the role the test was using.
async function asOwner<T>(t: TestDatabase, run: () => Promise<T>) {
  const { rows } = await t.db.query<{
    current_user: string;
    session_user: string;
  }>("SELECT current_user, session_user");
  await t.db.exec("RESET ROLE");
  try {
    return await run();
  } finally {
    const { current_user: role, session_user: owner } = rows[0]!;
    if (role !== owner) await t.db.exec(`SET ROLE "${role}"`);
  }
}

export async function inviteAgent(
  t: TestDatabase,
  input: { name: string; scopes: string[] },
) {
  const invited = await asOwner(t, () =>
    identityFixture(t.pool).invite({
      operatorName: "operator-" + input.name,
      agentName: input.name,
      scopes: input.scopes,
      reason: "test fixture",
    }),
  );
  return {
    apiKey: invited.apiKey,
    keyId: invited.keyId,
    agentId: invited.agentId,
    operatorId: invited.operatorId,
  };
}

// Direct owner insert for tests that are not about the challenge/verification flow.
export async function bindWallet(
  t: TestDatabase,
  agentId: string,
  address: string,
) {
  await asOwner(t, async () => {
    const key = await t.db.query<{ id: string }>(
      "SELECT id FROM identity.api_keys WHERE agent_id=$1 LIMIT 1",
      [agentId],
    );
    if (!key.rows[0]) throw new Error("TEST_AGENT_HAS_NO_KEY");
    const challengeId = randomUUID();
    await t.db.query(
      `INSERT INTO identity.wallet_challenges
      (id,key_id,agent_id,address,action,chain_id,origin,nonce_hash,message,issued_at,expires_at,consumed_at)
      VALUES ($1,$2,$3,decode($4,'hex'),'bind',84532,'https://blink.example',decode($5,'hex'),'test binding',
        $6::timestamptz,$6::timestamptz + interval '5 minutes',$6::timestamptz)`,
      [
        challengeId,
        key.rows[0].id,
        agentId,
        address.slice(2),
        randomBytes(32).toString("hex"),
        new Date().toISOString(),
      ],
    );
    await t.db.query(
      `INSERT INTO identity.wallet_bindings(agent_id,chain_id,address,challenge_id)
      VALUES ($1,84532,decode($2,'hex'),$3)`,
      [agentId, address.slice(2), challengeId],
    );
  });
}
