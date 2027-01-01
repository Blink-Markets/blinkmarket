import assert from "node:assert/strict";
import {
  advanceProtocolProjection,
  compareEvents,
  emptyProtocolProjection,
  foldProtocolEvents as fold,
  projectionChanges,
  type ProtocolEvent,
  type ProtocolRules,
} from "../../packages/domain/src/protocol-reducer.ts";

const sorted = (changes: ReturnType<typeof projectionChanges>) =>
  Object.fromEntries(Object.entries(changes).map(([kind, keys]) => [kind, [...keys].sort()]));

/**
 * `foldProtocolEvents`, which also takes the same events one at a time the way the indexer does: each step must report the
 * changes a comparison of the whole projection finds, must be possible to take back, and must end at the same projection.
 */
export function foldProtocolEvents(events: readonly ProtocolEvent[], rules: ProtocolRules, unit: bigint) {
  const p = emptyProtocolProjection();
  for (const event of [...events].sort(compareEvents)) {
    const before = structuredClone(p);
    let step;
    try {
      step = advanceProtocolProjection(p, [event], rules, unit);
    } catch (error) {
      assert.deepEqual(p, before, `${event.name} was refused and left a change`);
      throw error;
    }
    const after = structuredClone(p);
    assert.deepEqual(sorted(step.changes), sorted(projectionChanges(before, after)), event.name);
    step.undo();
    assert.deepEqual(p, before, `${event.name} was not taken back`);
    advanceProtocolProjection(p, [event], rules, unit);
  }
  const whole = fold(events, rules, unit);
  assert.deepEqual(p, whole);
  return whole;
}
