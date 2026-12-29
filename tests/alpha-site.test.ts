import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { awaitSite } from "./alpha/web-live/site.ts";

// The readiness wait of the website end-to-end test (tests/alpha/web-live): nothing past its deadline.

const started = { running: () => true, output: () => "Ready in 1ms" };

async function serving(handler: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/markets`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a server that answers before the deadline is ready", async () => {
  await serving(
    (_, response) => response.end(),
    (url) => assert.doesNotReject(awaitSite(started, url, Date.now() + 30_000)),
  );
});

test("an answer that arrives after the deadline is refused", async () => {
  const deadline = Date.now() + 2000;
  // The clock passes the deadline while the request is under way.
  let asked = false;
  await serving(
    (_, response) => {
      asked = true;
      response.end();
    },
    (url) =>
      assert.rejects(
        awaitSite(started, url, deadline, () => (asked ? deadline + 1 : deadline - 1000)),
        /answered after its deadline/,
      ),
  );
});

test("a request still open at the deadline is given up then", async () => {
  await serving(
    () => undefined,
    async (url) => {
      const from = Date.now();
      await assert.rejects(awaitSite(started, url, from + 300));
      // Well under the 5 s that a request may otherwise take.
      assert.ok(Date.now() - from < 4000, `given up after ${Date.now() - from} ms`);
    },
  );
});
