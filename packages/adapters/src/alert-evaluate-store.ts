import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  GLOBAL_ALERT_SCOPE,
  type AlertEpisode,
  type AlertEvaluateStore,
  type AlertFamily,
  type AlertObservation,
  type AlertObserved,
} from "@blink/ports";
import { createUnitOfWork } from "./database.js";
import { INDEXER_FRESH_SQL, INDEXER_LAGGING_SQL } from "./health-reader.js";
import { postgresOperatorStatusStore } from "./operator-status-store.js";

const MAX_DEPLOYMENTS = 10;
const MAX_JOB_TYPES = 10;
/** Per-market families report at most this many subjects per tick (the rest is flagged truncated). */
export const MAX_SUBJECTS_PER_FAMILY = 100;
const FAMILY_TIMEOUT_MS = 3000;
/** A FINAL market whose fees are still undistributed after this long is reported (informational). */
const FEES_UNDISTRIBUTED_AFTER_SECONDS = 86_400;
/**
 * deadline_far opens when remaining time to hardDeadline exceeds the class bound.
 * 30, 60 and 90 days. Constants, with no environment variable. Equality stays quiet.
 */
export const DEADLINE_FAR_BOUND_SECONDS = {
  A: 2_592_000,
  B: 5_184_000,
  C: 7_776_000,
} as const;
/**
 * keeper_overdue opens when a keeper transition has been due for more than this
 * many chain seconds. Constant, with no environment variable. Equality stays quiet.
 */
export const KEEPER_OVERDUE_AFTER_SECONDS = 600;
/** A manifest duration, in whole seconds, or null when it is missing or not a non-negative integer. */
const nonNegativeInteger = (value: unknown): number | null => {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};
const PRUNE_BATCH = 100;
const code = /^[A-Z0-9_]{1,64}$/;
const jobType = /^[a-z][a-z0-9_.]{0,63}$/;
/** Free text from the database never reaches an alert: anything outside the code format is replaced. */
const reasonOf = (value: unknown, fallback: string) =>
  typeof value === "string" && code.test(value) ? value : fallback;
const byMarketId = (a: string, b: string) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

type FamilyResult = { observations: AlertObservation[]; truncated?: boolean };

export function postgresAlertEvaluateStore(
  pool: Pool,
  options: {
    onError?: ((code: string) => void) | undefined;
    /** Set false for a single-connection test pool, where a held lock connection would deadlock. */
    jobLock?: boolean | undefined;
  } = {},
): AlertEvaluateStore {
  const uow = createUnitOfWork(pool);
  /** One family's reads in a transaction with its own statement timeout. */
  async function bounded<T>(run: (db: Pool) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      // One snapshot per family: the cursor check and the reads that depend on it agree.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${FAMILY_TIMEOUT_MS}`);
      const result = await run(client as unknown as Pool);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  /** The projection is trustworthy only on a readable, ungated cursor. */
  const cursorReadable = async (db: Pool, deploymentId: string) =>
    (
      await db.query<{ ok: boolean }>(
        `SELECT c.gate_reason IS NULL AS ok FROM chain.cursors c
         JOIN markets.protocol_deployments d ON d.deployment_id=c.deployment_id WHERE c.deployment_id=$1`,
        [deploymentId],
      )
    ).rows[0]?.ok === true;

  const families = {
    // The indexed pause projection (A3 operator status) for markets still open to trading.
    // Unknown while the cursor is gated or missing.
    async pauseProjection(
      db: Pool,
      deploymentId: string,
    ): Promise<FamilyResult | null> {
      if (!(await cursorReadable(db, deploymentId))) return null;
      const found: AlertObservation[] = [];
      const projection = await postgresOperatorStatusStore(
        db,
        deploymentId,
      ).pause();
      if (projection.globalPaused === true)
        found.push({
          family: "pause",
          subject: "global",
          reason: "GLOBAL_PAUSED",
        });
      const paused = projection.markets
        .filter((market) => market.paused)
        .map((market) => market.marketId);
      let live: string[] = [];
      if (paused.length)
        // A resolved market stays flagged paused until an admin unpauses it; it is no longer an incident.
        live = (
          await db.query<{ id: string }>(
            `SELECT market_id::text AS id FROM protocol.market_reads
             WHERE deployment_id=$1 AND state<>'FINAL' AND market_id::text=ANY($2::text[])`,
            [deploymentId, paused],
          )
        ).rows
          .map((row) => row.id)
          .sort(byMarketId);
      const truncated = live.length > MAX_SUBJECTS_PER_FAMILY;
      for (const id of live.slice(0, MAX_SUBJECTS_PER_FAMILY))
        found.push({
          family: "pause",
          subject: "market:" + id,
          reason: "MARKET_PAUSED",
        });
      return { observations: found, truncated };
    },
    // The health INDEXER_LAG freshness rule. A gated or missing cursor is itself the condition.
    async indexerLag(db: Pool, deploymentId: string): Promise<FamilyResult> {
      const cursor = (
        await db.query<{
          block_number: string;
          head_number: string;
          fresh: boolean;
          gate_reason: string | null;
          lagging: boolean;
        }>(
          `SELECT block_number::text,head_number::text,gate_reason,${INDEXER_FRESH_SQL} AS fresh,
             ${INDEXER_LAGGING_SQL} AS lagging FROM chain.cursors c WHERE deployment_id=$1`,
          [deploymentId],
        )
      ).rows[0];
      if (!cursor)
        return {
          observations: [
            {
              family: "indexer_lag",
              subject: "indexer",
              reason: "CURSOR_MISSING",
            },
          ],
        };
      if (cursor.fresh) return { observations: [] };
      return {
        observations: [
          {
            family: "indexer_lag",
            subject: "indexer",
            reason: reasonOf(
              cursor.gate_reason,
              cursor.lagging ? "LAG_BLOCKS" : "STALE_CURSOR",
            ),
            fields: {
              blockNumber: cursor.block_number,
              headNumber: cursor.head_number,
            },
          },
        ],
      };
    },
    // FINAL markets whose fee pool nobody distributed a day after the MarketFinalized block.
    // The platform has no action path: anyone may call distributeFees, so this only informs.
    // Unknown while the cursor is gated or missing, like the other indexed projections.
    async feesUndistributed(
      db: Pool,
      deploymentId: string,
    ): Promise<FamilyResult | null> {
      if (!(await cursorReadable(db, deploymentId))) return null;
      const { rows } = await db.query<{ id: string }>(
        `SELECT m.key AS id FROM protocol.markets m
         JOIN protocol.events e ON e.deployment_id=m.deployment_id AND e.canonical
           AND e.name='MarketFinalized' AND e.args->>'marketId'=m.key
         JOIN chain.blocks b ON b.deployment_id=e.deployment_id AND b.hash=e.block_hash AND b.canonical
         WHERE m.deployment_id=$1 AND m.data->>'state'='FINAL'
           AND NOT COALESCE((m.data->>'feesDistributed')::boolean,false)
           AND COALESCE((m.data->>'feePoolMicros')::numeric,0)>0
           AND b.timestamp::numeric < extract(epoch FROM blink.now())-${FEES_UNDISTRIBUTED_AFTER_SECONDS}
         ORDER BY m.key::numeric LIMIT ${MAX_SUBJECTS_PER_FAMILY + 1}`,
        [deploymentId],
      );
      return {
        observations: rows.slice(0, MAX_SUBJECTS_PER_FAMILY).map((row) => ({
          family: "fees_undistributed",
          subject: "market:" + row.id,
          reason: "FEES_UNDISTRIBUTED",
        })),
        truncated: rows.length > MAX_SUBJECTS_PER_FAMILY,
      };
    },
    // Remaining time to hardDeadline is past the class bound. The clock is the chain
    // cursor, not blink.now(). FINAL and CANCELLED stay quiet. Unknown while the cursor
    // is gated or missing. A bad class or hardDeadline skips that market.
    async deadlineFar(
      db: Pool,
      deploymentId: string,
    ): Promise<FamilyResult | null> {
      if (!(await cursorReadable(db, deploymentId))) return null;
      const { A, B, C } = DEADLINE_FAR_BOUND_SECONDS;
      const { rows } = await db.query<{ id: string }>(
        `SELECT m.key AS id FROM protocol.markets m
         JOIN chain.cursors c ON c.deployment_id=m.deployment_id
         WHERE m.deployment_id=$1
           AND COALESCE(m.data->>'state','') NOT IN ('FINAL','CANCELLED')
           AND m.data->>'class' IN ('A','B','C')
           AND COALESCE(m.data->>'hardDeadline','') ~ '^[0-9]+$'
           AND (m.data->>'hardDeadline')::numeric - c.block_timestamp::numeric > CASE m.data->>'class'
             WHEN 'A' THEN ${A}
             WHEN 'B' THEN ${B}
             WHEN 'C' THEN ${C}
           END
         ORDER BY m.key::numeric LIMIT ${MAX_SUBJECTS_PER_FAMILY + 1}`,
        [deploymentId],
      );
      return {
        observations: rows.slice(0, MAX_SUBJECTS_PER_FAMILY).map((row) => ({
          family: "deadline_far",
          subject: "market:" + row.id,
          reason: "DEADLINE_FAR",
        })),
        truncated: rows.length > MAX_SUBJECTS_PER_FAMILY,
      };
    },
    // An unsettled dispute with a restarted round, inside the manifest's
    // commit + reveal + appeal window. Equality opens. A missing or invalid
    // parameter makes the family unknown; there is no fallback window.
    async roundRestartedNearDeadline(
      db: Pool,
      deploymentId: string,
    ): Promise<FamilyResult | null> {
      if (!(await cursorReadable(db, deploymentId))) return null;
      const params = await db.query<{
        commit: string | null;
        reveal: string | null;
        appeal: string | null;
      }>(
        `SELECT manifest->'params'->>'commitSeconds' AS commit,
                manifest->'params'->>'revealSeconds' AS reveal,
                manifest->'params'->>'appealSeconds' AS appeal
         FROM markets.protocol_deployments WHERE deployment_id=$1`,
        [deploymentId],
      );
      const commit = nonNegativeInteger(params.rows[0]?.commit);
      const reveal = nonNegativeInteger(params.rows[0]?.reveal);
      const appeal = nonNegativeInteger(params.rows[0]?.appeal);
      if (commit === null || reveal === null || appeal === null) return null;
      const windowSeconds = commit + reveal + appeal;
      if (!Number.isSafeInteger(windowSeconds)) return null;
      const { rows } = await db.query<{ id: string }>(
        `SELECT d.key AS id FROM protocol.disputes d
         JOIN protocol.markets m ON m.deployment_id=d.deployment_id AND m.key=d.data->>'marketId'
         JOIN chain.cursors c ON c.deployment_id=d.deployment_id
         WHERE d.deployment_id=$1
           AND NOT COALESCE((d.data->>'settled')::boolean, false)
           AND COALESCE(m.data->>'state','') NOT IN ('FINAL','CANCELLED')
           AND COALESCE(m.data->>'hardDeadline','') ~ '^[0-9]+$'
           AND (m.data->>'hardDeadline')::numeric - c.block_timestamp::numeric <= $2
           AND EXISTS (
             SELECT 1 FROM protocol.rounds r
             WHERE r.deployment_id=d.deployment_id
               AND r.data->>'disputeId'=d.key
               AND COALESCE((r.data->>'restarted')::boolean, false)
           )
         ORDER BY d.key::numeric LIMIT ${MAX_SUBJECTS_PER_FAMILY + 1}`,
        [deploymentId, windowSeconds],
      );
      return {
        observations: rows.slice(0, MAX_SUBJECTS_PER_FAMILY).map((row) => ({
          family: "round_restarted_near_deadline",
          subject: "dispute:" + row.id,
          reason: "ROUND_RESTARTED_NEAR_DEADLINE",
        })),
        truncated: rows.length > MAX_SUBJECTS_PER_FAMILY,
      };
    },
    // A keeper transition that has been due for more than 600 chain seconds.
    // The clock is the chain cursor, not blink.now(). hardDeadline is checked first.
    // FINAL and CANCELLED stay quiet. Unknown while the cursor is gated or missing.
    async keeperOverdue(
      db: Pool,
      deploymentId: string,
    ): Promise<FamilyResult | null> {
      if (!(await cursorReadable(db, deploymentId))) return null;
      const overdue = KEEPER_OVERDUE_AFTER_SECONDS;
      const numeric = (expr: string) =>
        `COALESCE(${expr},'') ~ '^[0-9]+$'`;
      const { rows } = await db.query<{ id: string; reason: string }>(
        `SELECT m.key AS id, due.reason
         FROM protocol.markets m
         JOIN chain.cursors c ON c.deployment_id=m.deployment_id
         JOIN LATERAL (
           SELECT CASE
             WHEN ${numeric("m.data->>'hardDeadline'")}
               AND c.block_timestamp::numeric - (m.data->>'hardDeadline')::numeric > ${overdue}
               THEN 'FINALIZE_TIMEOUT'
             WHEN m.data->>'state'='PENDING'
               AND NOT COALESCE((m.data->>'creationChallenged')::boolean, false)
               AND ${numeric("m.data->>'openAt'")}
               AND c.block_timestamp::numeric - (m.data->>'openAt')::numeric > ${overdue}
               THEN 'OPEN'
             WHEN (
                 m.data->>'state'='DISPUTED'
                 OR (m.data->>'state'='PENDING' AND COALESCE((m.data->>'creationChallenged')::boolean, false))
               )
               AND EXISTS (
                 SELECT 1 FROM protocol.disputes d
                 JOIN protocol.rounds r ON r.deployment_id=d.deployment_id
                   AND r.data->>'disputeId'=d.key
                   AND COALESCE(r.data->>'round','')=COALESCE(d.data->>'currentRound','')
                 WHERE d.deployment_id=m.deployment_id
                   AND d.data->>'marketId'=m.key
                   AND NOT COALESCE((d.data->>'settled')::boolean, false)
                   AND NOT COALESCE((r.data->>'settled')::boolean, false)
                   AND ${numeric("r.data->>'revealEnd'")}
                   AND c.block_timestamp::numeric - (r.data->>'revealEnd')::numeric > ${overdue}
               )
               THEN 'SETTLE_ROUND'
             WHEN (
                 m.data->>'state'='DISPUTED'
                 OR (m.data->>'state'='PENDING' AND COALESCE((m.data->>'creationChallenged')::boolean, false))
               )
               AND EXISTS (
                 SELECT 1 FROM protocol.disputes d
                 JOIN protocol.rounds r ON r.deployment_id=d.deployment_id
                   AND r.data->>'disputeId'=d.key
                   AND COALESCE(r.data->>'round','')=COALESCE(d.data->>'currentRound','')
                 WHERE d.deployment_id=m.deployment_id
                   AND d.data->>'marketId'=m.key
                   AND NOT COALESCE((d.data->>'settled')::boolean, false)
                   AND COALESCE((r.data->>'settled')::boolean, false)
                   AND NOT COALESCE((r.data->>'restarted')::boolean, false)
                   AND ${numeric("r.data->>'appealEnd'")}
                   AND c.block_timestamp::numeric - (r.data->>'appealEnd')::numeric > ${overdue}
               )
               THEN 'FINALIZE_DISPUTE'
             WHEN m.data->>'state'='PROPOSED'
               AND EXISTS (
                 SELECT 1 FROM protocol.proposals p
                 WHERE p.deployment_id=m.deployment_id AND p.key=m.key
                   AND ${numeric("p.data->>'challengeEnd'")}
                   AND c.block_timestamp::numeric - (p.data->>'challengeEnd')::numeric > ${overdue}
               )
               THEN 'FINALIZE_UNCHALLENGED'
           END AS reason
         ) due ON due.reason IS NOT NULL
         WHERE m.deployment_id=$1
           AND COALESCE(m.data->>'state','') NOT IN ('FINAL','CANCELLED')
         ORDER BY m.key::numeric LIMIT ${MAX_SUBJECTS_PER_FAMILY + 1}`,
        [deploymentId],
      );
      return {
        observations: rows.slice(0, MAX_SUBJECTS_PER_FAMILY).map((row) => ({
          family: "keeper_overdue",
          subject: "market:" + row.id,
          reason: row.reason,
        })),
        truncated: rows.length > MAX_SUBJECTS_PER_FAMILY,
      };
    },
    // Jobs that went DEAD in the last 24 hours (finished_at: set by the queue when it dead-letters
    // a job). A job left DEAD forever must not hold the episode open, so the window decides.
    async jobsDead(db: Pool): Promise<FamilyResult> {
      const dead = await db.query<{
        type: string;
        total: string;
      }>(
        `SELECT type,sum(count(*)) OVER ()::text AS total FROM operations.jobs
         WHERE state='DEAD' AND finished_at>=blink.now()-interval '24 hours'
         GROUP BY type ORDER BY type COLLATE "C" LIMIT ${MAX_JOB_TYPES}`,
      );
      if (!dead.rows.length) return { observations: [] };
      return {
        observations: [
          {
            family: "jobs_dead",
            subject: "jobs",
            reason: "DEAD_JOBS",
            monotonic: true,
            fields: {
              count: dead.rows[0]!.total,
              jobTypes: dead.rows
                .map((row) => row.type)
                .filter((type) => jobType.test(type)),
            },
          },
        ],
      };
    },
  };

  return {
    async tryLock() {
      if (options.jobLock === false) return { release: async () => {} };
      const client = await pool.connect();
      try {
        const { rows } = await client.query(
          "SELECT pg_try_advisory_lock(hashtextextended('alert.evaluate:job',0)) AS locked",
        );
        if (rows[0].locked !== true) {
          client.release();
          return null;
        }
      } catch (error) {
        client.release();
        throw error;
      }
      return {
        async release() {
          try {
            await client.query(
              "SELECT pg_advisory_unlock(hashtextextended('alert.evaluate:job',0))",
            );
            client.release();
          } catch {
            // The session lock dies with a broken connection.
            client.release(true);
          }
        },
      };
    },
    async deployments() {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT deployment_id AS id FROM markets.protocol_deployments ORDER BY deployment_id COLLATE "C" LIMIT ${MAX_DEPLOYMENTS}`,
      );
      return rows.map((row) => row.id);
    },
    async observe(scope) {
      const result: AlertObserved = {
        observations: [],
        unknown: [],
        truncated: [],
      };
      // A family that fails or times out is unknown: it neither opens nor clears anything.
      const attempt = async (
        family: AlertFamily,
        run: (db: Pool) => Promise<FamilyResult | null>,
        covers: (subject: string) => boolean = () => true,
      ) => {
        try {
          const found = await bounded(run);
          if (found === null)
            return void result.unknown.push({ family, covers });
          for (const observation of found.observations)
            result.observations.push(
              found.truncated
                ? {
                    ...observation,
                    fields: { ...observation.fields, truncated: true },
                  }
                : observation,
            );
          if (found.truncated) result.truncated.push(family);
        } catch {
          result.unknown.push({ family, covers });
          options.onError?.("ALERT_EVALUATE_FAMILY_FAILED:" + family);
        }
      };
      if (scope === GLOBAL_ALERT_SCOPE) {
        await attempt("jobs_dead", families.jobsDead);
        return result;
      }
      await attempt("pause", (db) => families.pauseProjection(db, scope));
      await attempt("indexer_lag", (db) => families.indexerLag(db, scope));
      await attempt("fees_undistributed", (db) =>
        families.feesUndistributed(db, scope),
      );
      await attempt("deadline_far", (db) => families.deadlineFar(db, scope));
      await attempt("round_restarted_near_deadline", (db) =>
        families.roundRestartedNearDeadline(db, scope),
      );
      await attempt("keeper_overdue", (db) =>
        families.keeperOverdue(db, scope),
      );
      return result;
    },
    transition: (scope, scopeFamilies, observed, decide) =>
      uow.run(async (ctx) => {
        const db = uow.client(ctx);
        // Two evaluators (or a retried job) serialize here, so one transition is emitted once.
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "alert.evaluate:" + scope,
        ]);
        const now = new Date(
          (await db.query("SELECT blink.now() AS now")).rows[0].now,
        );
        // Long-inactive episodes go away, a bounded batch per tick.
        await db.query(
          `DELETE FROM operations.alert_episodes WHERE (deployment_id,family,subject) IN (
             SELECT deployment_id,family,subject FROM operations.alert_episodes
             WHERE deployment_id=$1 AND NOT active AND consecutive_failures=0
               AND last_alert_at<blink.now()-interval '30 days'
             ORDER BY last_alert_at LIMIT ${PRUNE_BATCH})`,
          [scope],
        );
        // Everything decide may need: active episodes, the rpc streak row, the observed subjects.
        const { rows } = await db.query(
          `SELECT family,subject,active,reason,opened_at,last_alert_at,consecutive_failures,last_count::text
           FROM operations.alert_episodes WHERE deployment_id=$1 AND family=ANY($2::text[])
             AND (active OR family='rpc' OR (family,subject) IN (SELECT * FROM unnest($3::text[],$4::text[])))`,
          [
            scope,
            scopeFamilies,
            observed.map((o) => o.family),
            observed.map((o) => o.subject),
          ],
        );
        const episodes: AlertEpisode[] = rows.map((row) => ({
          family: row.family as AlertFamily,
          subject: row.subject,
          active: row.active,
          reason: row.reason,
          openedAt: row.opened_at && new Date(row.opened_at),
          lastAlertAt: row.last_alert_at && new Date(row.last_alert_at),
          consecutiveFailures: row.consecutive_failures,
          lastCount: Number(row.last_count),
        }));
        const changes = decide({ episodes, now });
        for (const change of changes) {
          const saved = await db.query(
            `INSERT INTO operations.alert_episodes(deployment_id,family,subject,active,reason,opened_at,last_alert_at,consecutive_failures,last_count,alert_seq)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (deployment_id,family,subject) DO UPDATE SET active=EXCLUDED.active,reason=EXCLUDED.reason,
               opened_at=EXCLUDED.opened_at,last_alert_at=EXCLUDED.last_alert_at,
               consecutive_failures=EXCLUDED.consecutive_failures,last_count=EXCLUDED.last_count,
               alert_seq=operations.alert_episodes.alert_seq+$10
             RETURNING alert_seq::text`,
            [
              scope,
              change.family,
              change.subject,
              change.active,
              change.reason,
              change.openedAt,
              change.lastAlertAt,
              change.consecutiveFailures,
              change.lastCount,
              change.emit ? 1 : 0,
            ],
          );
          if (!change.emit) continue;
          await db.query(
            "INSERT INTO operations.outbox(id,event_type,aggregate_id,event_version,payload) VALUES($1,$2,$3,$4,$5)",
            [
              randomUUID(),
              "alert." + change.family,
              // The episode's opening time is part of the identity: a pruned subject that recurs
              // can never collide with an older episode's alerts.
              JSON.stringify([
                "alert",
                scope,
                change.family,
                change.subject,
                (change.openedAt ?? now).getTime(),
              ]),
              saved.rows[0].alert_seq,
              {
                ...change.emit.fields,
                ...(scope === GLOBAL_ALERT_SCOPE
                  ? {}
                  : { deploymentId: scope }),
                family: change.family,
                state: change.emit.state,
                subject: change.subject,
                reason: change.reason,
                since: Math.floor(
                  (change.openedAt ?? now).getTime() / 1000,
                ).toString(),
              },
            ],
          );
        }
        return changes;
      }),
  };
}
