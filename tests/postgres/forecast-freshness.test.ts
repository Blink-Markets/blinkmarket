import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withDatabase } from "../helpers/postgres-database.js";
import { identityFixture } from "../helpers/identity-fixture.js";
import { postgresForecastStore } from "../../packages/adapters/src/forecast-store.js";

const DEPLOYMENT = "pg-freshness";
const HOUR = 3600;
const DAY = 86_400;
const NONE = "0x" + "00".repeat(32);
const forecaster = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const contentHash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
/** Ids that sort by n, so submission-id order is the order a test names. */
const submissionId = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

/** One agent per forecaster: submissions are unique per window and agent. */
async function agents(owner: Pool, count: number) {
  const fixture = identityFixture(owner);
  return Promise.all(
    Array.from({ length: count }, (_, i) =>
      fixture.invite({
        operatorName: "fixture" + i,
        agentName: "fixture" + i,
        scopes: ["forecast:write"],
        reason: "freshness fixture",
      }),
    ),
  );
}
type Agent = Awaited<ReturnType<typeof agents>>[number];

/** A window whose deadline is `secondsAgo` before the database's now (negative: after it). */
async function window(
  owner: Pool,
  marketId: number,
  horizonType: "DAILY" | "PRE_CLOSE",
  secondsAgo: number,
  openLead = 1800,
) {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO forecasts.windows(id,deployment_id,market_id,horizon_type,scheduled_at,open_at,deadline)
     SELECT $1,$2,$3,$4,d,d-$6::double precision*interval '1 second',d
     FROM (SELECT date_trunc('seconds',blink.now())-$5::double precision*interval '1 second' AS d) stamp`,
    [id, DEPLOYMENT, marketId, horizonType, secondsAgo, openLead],
  );
  return id;
}

/** Writes an answer as the owner, so a window needs no clock juggling to hold answers before it closes. */
async function answer(
  owner: Pool,
  agent: Agent,
  windowId: string,
  n: number,
  options: { hash?: string; id?: number; withdrawn?: boolean } = {},
) {
  const id = submissionId(options.id ?? n);
  await owner.query(
    `INSERT INTO forecasts.submissions(id,window_id,agent_id,operator_id,key_id,forecaster_address,digest,signature,
       content_hash,verified_block,probability_bps,received_at)
     VALUES($1,$2,$3,$4,$5,decode($6,'hex'),decode($7,'hex'),$8,decode($9,'hex'),1,6000,
       (SELECT deadline FROM forecasts.windows WHERE id=$2)-interval '5 minutes')`,
    [
      id,
      windowId,
      agent.agentId,
      agent.operatorId,
      agent.keyId,
      forecaster(n).slice(2),
      randomBytes(32).toString("hex"),
      "0x" + "11".repeat(65),
      (options.hash ?? contentHash(n)).slice(2),
    ],
  );
  if (options.withdrawn)
    await owner.query(
      `INSERT INTO forecasts.annotations(id,submission_id,kind,reason,actor)
       VALUES($1,$2,'WITHDRAWN','Withdrawn by the forecaster',$3)`,
      [randomUUID(), id, forecaster(n)],
    );
  return id;
}

test("real PostgreSQL: latestClosedWindows returns the newest N closed windows newest first and skips open and upcoming ones", async () => {
  await withDatabase(async ({ owner, login }) => {
    const store = postgresForecastStore(await login({ memberOf: ["blink_api"] }), DEPLOYMENT);
    // Closed: a daily window at -5 days to -1 day, and a pre-close window sharing the deadline of -2 days.
    const daily = new Map<number, string>();
    for (let d = 5; d >= 1; d--) daily.set(d, await window(owner, 1, "DAILY", d * DAY));
    const preClose = await window(owner, 1, "PRE_CLOSE", 2 * DAY);
    // Not closed: open (deadline in an hour, opened already), upcoming (opens in an hour), and another market.
    await window(owner, 1, "DAILY", -HOUR, 2 * HOUR);
    await window(owner, 1, "PRE_CLOSE", -3 * HOUR, HOUR);
    await window(owner, 2, "DAILY", HOUR);
    // A different deployment's window is never read.
    await owner.query(
      `INSERT INTO forecasts.windows(id,deployment_id,market_id,horizon_type,scheduled_at,open_at,deadline)
       SELECT $1,'other-deployment',1,'DAILY',d,d-interval '30 minutes',d FROM (SELECT blink.now()-interval '1 hour' AS d) s`,
      [randomUUID()],
    );

    const three = await store.latestClosedWindows("1", 3);
    // Newest first by (scheduledAt, horizon): the day -1 window, then -2 days PRE_CLOSE, then -2 days DAILY.
    assert.deepEqual(
      three.map((w) => w.id),
      [daily.get(1)!, preClose, daily.get(2)!],
    );
    assert.deepEqual(
      three.map((w) => w.horizonType),
      ["DAILY", "PRE_CLOSE", "DAILY"],
    );
    for (const w of three) {
      assert.equal(w.marketId, "1");
      assert.ok(w.scheduledAt instanceof Date && w.deadline instanceof Date && w.openAt instanceof Date);
      assert.equal(w.deadline.getTime(), w.scheduledAt.getTime());
    }
    // More than exist: all six closed windows, and no open, upcoming, other-market or other-deployment one.
    const all = await store.latestClosedWindows("1", 50);
    assert.deepEqual(
      all.map((w) => w.id),
      [daily.get(1)!, preClose, daily.get(2)!, daily.get(3)!, daily.get(4)!, daily.get(5)!],
    );
    assert.deepEqual(await store.latestClosedWindows("3", 10), []);
    // Market 2 has its own closed window, and market 1's list holds none of it.
    assert.equal((await store.latestClosedWindows("2", 10)).length, 1);
    // The result is the same as the market's own listing, newest first, for the closed ones.
    const listed = await store.windows("1", 100, null);
    const closedByListing = listed.filter((w) => w.deadline.getTime() <= Date.now()).reverse();
    assert.deepEqual(
      all.map((w) => w.id),
      closedByListing.map((w) => w.id),
    );
  });
});

test("real PostgreSQL: a market with 150 windows returns the latest 120 rows (60 deadlines) in one call", async () => {
  await withDatabase(async ({ owner, login }) => {
    const api = await login({ memberOf: ["blink_api"] });
    let queries = 0;
    const counted = new Proxy(api, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "query") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) => {
          queries++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const store = postgresForecastStore(counted, DEPLOYMENT);
    // 75 deadlines, each with a daily and a pre-close window: 150 windows, all closed.
    await owner.query(
      `INSERT INTO forecasts.windows(id,deployment_id,market_id,horizon_type,scheduled_at,open_at,deadline)
       SELECT gen_random_uuid(),$1,1,t.type,d.at,d.at-interval '30 minutes',d.at
       FROM (SELECT date_trunc('seconds',blink.now())-n*interval '1 day' AS at FROM generate_series(1,75) n) d
       CROSS JOIN (VALUES ('DAILY'),('PRE_CLOSE')) t(type)`,
      [DEPLOYMENT],
    );
    assert.equal(
      (await owner.query("SELECT count(*)::int AS n FROM forecasts.windows WHERE market_id=1")).rows[0].n,
      150,
    );
    queries = 0;
    const rows = await store.latestClosedWindows("1", 120);
    assert.equal(queries, 1, "one query");
    assert.equal(rows.length, 120);
    const deadlines = [...new Set(rows.map((w) => w.scheduledAt.getTime()))];
    assert.equal(deadlines.length, 60);
    // Newest first, with the pre-close window before the daily one of the same deadline.
    for (let i = 1; i < rows.length; i++) {
      const [a, b] = [rows[i - 1]!, rows[i]!];
      assert.ok(
        a.scheduledAt.getTime() > b.scheduledAt.getTime() ||
          (a.scheduledAt.getTime() === b.scheduledAt.getTime() && a.horizonType === "PRE_CLOSE" && b.horizonType === "DAILY"),
        `row ${i} is in order`,
      );
    }
    // They are the 60 newest deadlines: nothing older than the 60th day is in.
    const oldestKept = (
      await owner.query(
        "SELECT min(scheduled_at) AS at FROM (SELECT DISTINCT scheduled_at FROM forecasts.windows WHERE market_id=1 ORDER BY scheduled_at DESC LIMIT 60) s",
      )
    ).rows[0].at as Date;
    assert.equal(Math.min(...deadlines), oldestKept.getTime());
    // A limit of 0 reads nothing.
    assert.deepEqual(await store.latestClosedWindows("1", 0), []);
  });
});

test("real PostgreSQL: latestClosedWindows with a cutoff reads the windows closed by that time, not by the database clock", async () => {
  await withDatabase(async ({ owner, login }) => {
    const store = postgresForecastStore(await login({ memberOf: ["blink_api"] }), DEPLOYMENT);
    const daily = new Map<number, string>();
    for (let d = 3; d >= 1; d--) daily.set(d, await window(owner, 1, "DAILY", d * DAY));
    const now = new Date((await owner.query("SELECT blink.now() AS now")).rows[0].now);
    // A cutoff at the database clock, or none, reads every closed window.
    assert.equal((await store.latestClosedWindows("1", 10, now)).length, 3);
    assert.equal((await store.latestClosedWindows("1", 10)).length, 3);
    // A cutoff between the deadlines of day -3 and day -2 hides the two later ones, though they are closed now.
    const cutoff = new Date(now.getTime() - 2.5 * DAY * 1000);
    assert.deepEqual(
      (await store.latestClosedWindows("1", 10, cutoff)).map((w) => w.id),
      [daily.get(3)!],
    );
    // A deadline exactly at the cutoff is closed, as it is at the database clock.
    const exact = (
      await owner.query("SELECT deadline FROM forecasts.windows WHERE id=$1", [daily.get(2)!])
    ).rows[0].deadline as Date;
    assert.deepEqual(
      (await store.latestClosedWindows("1", 10, exact)).map((w) => w.id),
      [daily.get(2)!, daily.get(3)!],
    );
    // A cutoff later than the database clock does not open a window early.
    const future = new Date(now.getTime() + 10 * DAY * 1000);
    await window(owner, 1, "DAILY", -HOUR, 2 * HOUR);
    assert.equal((await store.latestClosedWindows("1", 10, future)).length, 3);
  });
});

test("real PostgreSQL: closedAnswerRows counts standing answers with and without content, ignores withdrawn answers, and returns the first N with content in submission-id order", async () => {
  await withDatabase(async ({ owner, login }) => {
    const store = postgresForecastStore(await login({ memberOf: ["blink_api"] }), DEPLOYMENT);
    const who = await agents(owner, 7);
    const w = await window(owner, 1, "DAILY", DAY);
    // Submission ids 1..7 name the order. 2 and 5 carry no content; 4 is withdrawn (it has content).
    await answer(owner, who[5]!, w, 6, { id: 1 });
    await answer(owner, who[0]!, w, 1, { id: 5, hash: NONE });
    await answer(owner, who[1]!, w, 2, { id: 2 });
    await answer(owner, who[2]!, w, 3, { id: 3, hash: NONE });
    await answer(owner, who[3]!, w, 4, { id: 4, withdrawn: true });
    await answer(owner, who[4]!, w, 5, { id: 6 });
    await answer(owner, who[6]!, w, 7, { id: 7 });
    const [rows] = await store.closedAnswerRows([[w]], 3);
    assert.equal(rows!.withContent, 4); // ids 1, 2, 6 and 7 have content and stand
    assert.equal(rows!.withoutContent, 2); // ids 3 and 5
    assert.deepEqual(
      rows!.notes.map((n) => [n.forecaster, n.contentHash, n.horizon]),
      [
        [forecaster(6), contentHash(6), 0],
        [forecaster(2), contentHash(2), 0],
        [forecaster(5), contentHash(5), 0],
      ],
    );
    for (const n of rows!.notes) {
      assert.ok(n.receivedAt instanceof Date);
      assert.equal(typeof n.horizon, "number");
    }
    // The cap is a limit on notes only; the counts always cover every standing answer.
    const [wide] = await store.closedAnswerRows([[w]], 50);
    assert.equal(wide!.notes.length, 4);
    assert.equal(wide!.withContent, 4);
    const [none] = await store.closedAnswerRows([[w]], 0);
    assert.deepEqual(none!.notes, []);
    assert.equal(none!.withContent, 4);
    assert.equal(none!.withoutContent, 2);
    // Hashes come back in lower case, as 0x plus 64 hex digits.
    for (const n of wide!.notes) assert.match(n.contentHash, /^0x[0-9a-f]{64}$/);
    for (const n of wide!.notes) assert.match(n.forecaster, /^0x[0-9a-f]{40}$/);
  });
});

test("real PostgreSQL: closedAnswerRows caps per deadline: a daily and a pre-close window pool their answers (the first window's first, then the second's), with their horizons", async () => {
  await withDatabase(async ({ owner, login }) => {
    const store = postgresForecastStore(await login({ memberOf: ["blink_api"] }), DEPLOYMENT);
    const who = await agents(owner, 8);
    const daily = await window(owner, 1, "DAILY", DAY);
    const preClose = await window(owner, 1, "PRE_CLOSE", DAY);
    // Four answers with a note in each window (eight in all), as in the plan's worked example.
    for (let i = 0; i < 4; i++) await answer(owner, who[i]!, daily, 10 + i, { id: 10 + i });
    for (let i = 0; i < 4; i++) await answer(owner, who[4 + i]!, preClose, 20 + i, { id: 20 + i });
    // The group lists the windows in the order the client reads them: the daily window first.
    const [pooled] = await store.closedAnswerRows([[daily, preClose]], 5);
    assert.equal(pooled!.withContent, 8);
    assert.equal(pooled!.withoutContent, 0);
    assert.deepEqual(
      pooled!.notes.map((n) => [n.forecaster, n.horizon]),
      [
        [forecaster(10), 0],
        [forecaster(11), 0],
        [forecaster(12), 0],
        [forecaster(13), 0],
        [forecaster(20), 1],
      ],
    );
    // A per-window cap would have returned all eight; the pool returns five and leaves three unfetched.
    assert.equal(pooled!.withContent - pooled!.notes.length, 3);
    // The order inside a group is the caller's: with the pre-close window first, its answers come first.
    const [reversed] = await store.closedAnswerRows([[preClose, daily]], 5);
    assert.deepEqual(
      reversed!.notes.map((n) => [n.forecaster, n.horizon]),
      [
        [forecaster(20), 1],
        [forecaster(21), 1],
        [forecaster(22), 1],
        [forecaster(23), 1],
        [forecaster(10), 0],
      ],
    );
    // Several deadlines in one call give one result each, in the order asked, and do not mix.
    const other = await window(owner, 1, "DAILY", 2 * DAY);
    await answer(owner, who[0]!, other, 30, { id: 30 });
    await answer(owner, who[1]!, other, 31, { id: 31, hash: NONE });
    const results = await store.closedAnswerRows([[other], [daily, preClose], [preClose]], 2);
    assert.equal(results.length, 3);
    assert.deepEqual(
      results.map((r) => [r.withContent, r.withoutContent, r.notes.length]),
      [
        [1, 1, 1],
        [8, 0, 2],
        [4, 0, 2],
      ],
    );
    assert.deepEqual(results[0]!.notes.map((n) => n.forecaster), [forecaster(30)]);
    assert.deepEqual(results[2]!.notes.map((n) => [n.forecaster, n.horizon]), [
      [forecaster(20), 1],
      [forecaster(21), 1],
    ]);
  });
});

test("real PostgreSQL: closedAnswerRows gives a window with no answers zero counts, and never reads an open window", async () => {
  await withDatabase(async ({ owner, login }) => {
    const store = postgresForecastStore(await login({ memberOf: ["blink_api"] }), DEPLOYMENT);
    const [who] = await agents(owner, 1);
    const empty = await window(owner, 1, "DAILY", DAY);
    const open = await window(owner, 1, "DAILY", -HOUR, 2 * HOUR);
    await answer(owner, who!, open, 1);
    const [noAnswers, sealed] = await store.closedAnswerRows([[empty], [open]], 5);
    assert.deepEqual(noAnswers, { withoutContent: 0, withContent: 0, notes: [] });
    // The answers of a window that has not closed stay sealed, whatever ids a caller passes.
    assert.deepEqual(sealed, { withoutContent: 0, withContent: 0, notes: [] });
    assert.deepEqual(await store.closedAnswerRows([], 5), []);
    // A group of unknown window ids is a group with no answers, not an error.
    assert.deepEqual(await store.closedAnswerRows([[randomUUID()]], 5), [
      { withoutContent: 0, withContent: 0, notes: [] },
    ]);
  });
});

test("real PostgreSQL: closedAnswerRows reads only this deployment's windows", async () => {
  await withDatabase(async ({ owner, login }) => {
    const api = await login({ memberOf: ["blink_api"] });
    const store = postgresForecastStore(api, DEPLOYMENT);
    const [who] = await agents(owner, 1);
    const foreign = randomUUID();
    await owner.query(
      `INSERT INTO forecasts.windows(id,deployment_id,market_id,horizon_type,scheduled_at,open_at,deadline)
       SELECT $1,'other-deployment',1,'DAILY',d,d-interval '30 minutes',d FROM (SELECT blink.now()-interval '1 day' AS d) s`,
      [foreign],
    );
    await answer(owner, who!, foreign, 1);
    assert.deepEqual(await store.closedAnswerRows([[foreign]], 5), [{ withoutContent: 0, withContent: 0, notes: [] }]);
    assert.deepEqual(await postgresForecastStore(api, "other-deployment").closedAnswerRows([[foreign]], 5), [
      { withoutContent: 0, withContent: 1, notes: [{ forecaster: forecaster(1), contentHash: contentHash(1), receivedAt: (await owner.query("SELECT received_at FROM forecasts.submissions")).rows[0].received_at, horizon: 0 }] },
    ]);
  });
});
