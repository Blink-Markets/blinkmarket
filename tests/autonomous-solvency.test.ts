import assert from "node:assert/strict";
import { test } from "node:test";
import { assertJurorsCovered } from "../scripts/alpha-autonomous.ts";

const reads = (values: Record<string, bigint>) => async (what: string) => values[what]!;
// Powers of two, so that a sum left out of the check shows.
const sums = { totalStaked: 8n, totalPending: 4n, undistributedSlashed: 2n, rewardsOwed: 1n };

test("the drill accepts a juror contract whose balance covers its four sums", async () => {
  assert.deepEqual(await assertJurorsCovered(reads({ ...sums, balance: 15n })), { ...sums, balance: 15n });
});

test("the drill refuses a juror contract that is one base unit short of its four sums", async () => {
  await assert.rejects(assertJurorsCovered(reads({ ...sums, balance: 14n })), /holds 14, its four sums are 15/);
});

test("the drill refuses a juror contract in which nobody staked", async () => {
  await assert.rejects(assertJurorsCovered(reads({ ...sums, totalStaked: 0n, balance: 15n })), /no juror stake/);
});
