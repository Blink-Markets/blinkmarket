import { createTestDatabase } from "./database.js";

/**
 * A test database connected as `blink_worker`. One PGlite session serializes checkout, so this is NOT a
 * multi-connection lock test; real races live in tests/postgres.
 */
export async function migratedPglite() {
  const { db, pool } = await createTestDatabase();
  await db.exec("SET ROLE blink_worker");
  return {
    db,
    pool,
    /** Moves blink.now() forward for this session without sleeping. */
    async advanceClock(seconds: number) {
      await db.query(
        "SELECT set_config('blink.test_clock_offset_seconds', $1, false)",
        [String(seconds)],
      );
    },
    /** Runs privileged fixture work, then returns to the worker role. */
    async asOwner<T>(work: () => Promise<T>): Promise<T> {
      await db.exec("RESET ROLE");
      try {
        return await work();
      } finally {
        await db.exec("SET ROLE blink_worker");
      }
    },
  };
}
