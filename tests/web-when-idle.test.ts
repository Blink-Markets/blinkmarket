import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { whenIdle } from "../apps/web/lib/when-idle.ts";

// A browser as far as whenIdle sees it: the load event, and what is to run when idle (or, without that, after a while).
let load: (() => void) | undefined;
let queue: Map<number, () => void>;
let page: { readyState: string };

function browser(idleCallback: boolean) {
  let id = 0;
  const add = (task: () => void) => (queue.set(++id, task), id);
  const remove = (key: number) => void queue.delete(key);
  Object.assign(globalThis, {
    document: page,
    window: {
      addEventListener: (_: string, listener: () => void) => (load = listener),
      removeEventListener: (_: string, listener: () => void) => void (load === listener && (load = undefined)),
      ...(idleCallback ? { requestIdleCallback: add, cancelIdleCallback: remove } : { setTimeout: add, clearTimeout: remove }),
    },
  });
}
const idle = () => {
  const tasks = [...queue.values()];
  queue.clear();
  for (const task of tasks) task();
};

beforeEach(() => {
  load = undefined;
  queue = new Map();
  page = { readyState: "interactive" };
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
});

for (const [name, idleCallback] of [["with requestIdleCallback", true], ["without it", false]] as const) {
  test(`whenIdle runs its task once, after the load and when idle, ${name}`, () => {
    browser(idleCallback);
    let runs = 0;
    whenIdle(() => (runs += 1));
    idle();
    assert.equal(runs, 0);
    load!();
    assert.equal(runs, 0);
    idle();
    idle();
    assert.equal(runs, 1);
  });

  test(`a cancelled task never runs, ${name}`, () => {
    browser(idleCallback);
    let runs = 0;
    const task = () => (runs += 1);
    // Cancelled before the load.
    whenIdle(task)();
    load?.();
    idle();
    assert.equal(runs, 0);
    // Cancelled between the load and the idle moment.
    const cancel = whenIdle(task);
    load!();
    cancel();
    idle();
    assert.equal(runs, 0);
    // Cancelled on a page that had loaded already.
    page.readyState = "complete";
    whenIdle(task)();
    idle();
    assert.equal(runs, 0);
  });
}
