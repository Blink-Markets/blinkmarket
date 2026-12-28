import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { createPublicClient, http, numberToHex, serializeErc6492Signature, type Hex } from "viem";
import { rpcSignatureVerifier, viemSignatureVerifier } from "../packages/adapters/src/signature-verifier.ts";
import { quoteTypedData, verifySignedQuote, type QuoteVerificationContext } from "../packages/client/src/index.ts";
import { SignatureCheckUnavailable } from "../packages/ports/src/signature.ts";
import { testAccounts } from "./helpers/protocol-fixture.js";
import { hash, protocolManifest } from "./helpers/protocol-index.js";
import { mockNode, WORDINGS, type Reply } from "./helpers/mock-node.ts";
import { UNIT_6 } from "./helpers/units.ts";

// The service's check of a maker with code against a mock node: a node's failure is never a verdict.

const YES = numberToHex(1, { size: 32 });
const NO = numberToHex(0, { size: 32 });
const WALLET = `0x${"c0de".repeat(10)}`;
const signature = `0x${"11".repeat(65)}` as Hex;
const wrapped = serializeErc6492Signature({ address: testAccounts.admin.address, data: "0x", signature });
const deployment = protocolManifest("service-verifier");
const quote = {
  marketId: "1",
  specHash: hash(77),
  maker: WALLET,
  taker: testAccounts.taker.address.toLowerCase(),
  side: "0" as const,
  quantity: "10",
  priceBps: "4000",
  validAfter: "1000",
  expiresAt: "1030",
  nonce: "7",
  epoch: "0",
};
const context = (publicClient: QuoteVerificationContext["publicClient"]): QuoteVerificationContext => ({
  publicClient,
  deployment,
  unit: UNIT_6,
  market: { marketId: "1", specHash: hash(77), closeAt: 2000 },
  rfq: { marketId: "1", side: "YES", quantity: "10", taker: quote.taker },
  now: 1010n,
  feeBps: 100,
});
const ask = (publicClient: ReturnType<typeof createPublicClient>, sent: Hex) =>
  viemSignatureVerifier(publicClient).verifyTypedData({
    address: WALLET as Hex,
    typedData: quoteTypedData(quote, deployment),
    signature: sent,
  });

test("the service asks a maker with code what the client asks, with the same gas", async () => {
  const node = await mockNode(() => ({ result: YES }));
  try {
    for (const bytes of [0, 1, 65, 8192]) {
      const sent = `0x${"ab".repeat(bytes)}` as Hex;
      node.calls.length = 0;
      await verifySignedQuote(quote, sent, context(node.publicClient));
      assert.equal((await ask(node.publicClient, sent)).valid, true);
      const [client, service] = node.calls;
      assert.equal(service!.data, client!.data, `${bytes} bytes: calldata`);
      assert.equal(service!.gas, client!.gas, `${bytes} bytes: gas`);
      assert.equal(service!.gas, numberToHex(16_777_216), `${bytes} bytes`);
      assert.equal(service!.to, undefined);
    }
  } finally {
    await node.close();
  }
});

test("the word of the check is the verdict, and any other answer is unavailable", async () => {
  for (const [result, valid] of [[YES, true], [NO, false]] as const) {
    const node = await mockNode(() => ({ result }));
    try {
      for (const sent of [signature, wrapped]) assert.equal((await ask(node.publicClient, sent)).valid, valid);
    } finally {
      await node.close();
    }
  }
  for (const result of ["0x", "0x01", numberToHex(2, { size: 32 }), `${YES}00`]) {
    const node = await mockNode(() => ({ result }));
    try {
      for (const sent of [signature, wrapped])
        await assert.rejects(ask(node.publicClient, sent), SignatureCheckUnavailable, `${result}, ${sent.length}`);
    } finally {
      await node.close();
    }
  }
});

test("a node or transport failure is unavailable, however it is worded, and never a verdict", async () => {
  const failures: [string, Reply][] = [
    ["HTTP 500", { status: 500 }],
    ["HTTP 503", { status: 503 }],
    ["HTTP 429", { status: 429 }],
    ["timeout", "silence"],
    ["internal error", { error: { code: -32603, message: "Internal error" } }],
    ["header not found", { error: { code: -32000, message: "header not found" } }],
    ["rate limited", { error: { code: -32005, message: "limit exceeded" } }],
    // A wallet's failure is the check's zero word, so an error that speaks of one is the node's own.
    ...WORDINGS.map((error): [string, Reply] => [`${error.code} ${error.message}`, { error }]),
  ];
  for (const [label, reply] of failures) {
    const node = await mockNode(() => reply);
    try {
      for (const sent of [signature, wrapped])
        await assert.rejects(ask(node.publicClient, sent), SignatureCheckUnavailable, `${label}, ${sent.length}`);
    } finally {
      await node.close();
    }
  }
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const nobody = createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) });
  for (const sent of [signature, wrapped]) await assert.rejects(ask(nobody, sent), SignatureCheckUnavailable);
});

/**
 * A JSON-RPC node for an EOA's check. The calls `fails` names get a 429 that asks for a long wait (`refuse`), no
 * answer (`hang`), an answer that stops halfway (`stall`), or the right answer after four seconds (`slow`).
 */
async function limitedNode(
  fails: (method: string, seen: number) => boolean,
  how: "refuse" | "hang" | "stall" | "slow" = "refuse",
) {
  const seen = new Map<string, number>();
  /** One promise for each stalled answer: settled when the client gave its connection up. */
  const abandoned: Promise<unknown>[] = [];
  const answers: Record<string, string> = { eth_blockNumber: "0x1", eth_getCode: "0x", eth_call: "0x01" };
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const count = (seen.get(method) ?? 0) + 1;
      seen.set(method, count);
      const answer = () =>
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method] }));
      if (!fails(method, count)) return void answer();
      if (how === "refuse") response.writeHead(429, { "retry-after": "11" }).end();
      if (how === "slow") setTimeout(answer, 4_000);
      if (how === "stall") {
        abandoned.push(once(response, "close"));
        response.writeHead(200, { "content-type": "application/json" }).write('{"jsonrpc":');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    seen,
    abandoned,
    url,
    verifier: rpcSignatureVerifier(url),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("a signature check outlives one refusal of each call, and asks a node that keeps refusing twice", { timeout: 10_000 }, async () => {
  const message = "blink";
  const check = {
    address: testAccounts.maker.address,
    message,
    signature: await testAccounts.maker.signMessage({ message }),
  };
  const flaky = await limitedNode((_method, count) => count === 1);
  try {
    assert.equal((await flaky.verifier.verifyMessage(check)).valid, true);
    assert.deepEqual(Object.fromEntries(flaky.seen), { eth_blockNumber: 2, eth_getCode: 2, eth_call: 2 });
  } finally {
    await flaky.close();
  }
  const down = await limitedNode(() => true);
  try {
    await assert.rejects(down.verifier.verifyMessage(check), SignatureCheckUnavailable);
    assert.deepEqual(Object.fromEntries(down.seen), { eth_blockNumber: 2 });
  } finally {
    await down.close();
  }
});

test("a signature check outlives one call that gets no answer, within seconds", { timeout: 9_000 }, async () => {
  const message = "blink";
  const signature = await testAccounts.maker.signMessage({ message });
  const node = await limitedNode((method, count) => method === "eth_blockNumber" && count === 1, "hang");
  try {
    assert.equal((await node.verifier.verifyMessage({ address: testAccounts.maker.address, message, signature })).valid, true);
    assert.deepEqual(Object.fromEntries(node.seen), { eth_blockNumber: 2, eth_getCode: 1, eth_call: 1 });
  } finally {
    await node.close();
  }
});

test("a signature check ends within its deadline when answers stop halfway or are slow, and leaves no request open", { timeout: 14_000 }, async () => {
  const message = "blink";
  const check = {
    address: testAccounts.maker.address,
    message,
    signature: await testAccounts.maker.signMessage({ message }),
  };
  const stalledOnce = await limitedNode((method, count) => method === "eth_getCode" && count === 1, "stall");
  const stalled = await limitedNode(() => true, "stall");
  const slow = await limitedNode(() => true, "slow");
  try {
    const refused = async (node: typeof slow) => {
      const start = Date.now();
      await assert.rejects(node.verifier.verifyMessage(check), SignatureCheckUnavailable);
      return Date.now() - start;
    };
    const [verdict, ...waited] = await Promise.all([
      stalledOnce.verifier.verifyMessage(check),
      refused(stalled),
      refused(slow),
    ]);
    assert.equal(verdict.valid, true);
    assert.deepEqual(Object.fromEntries(stalledOnce.seen), { eth_blockNumber: 1, eth_getCode: 2, eth_call: 1 });
    for (const ms of waited) assert.ok(ms < 12_000, `took ${ms} ms`);
    assert.deepEqual(Object.fromEntries(stalled.seen), { eth_blockNumber: 2 });
    // The deadline falls in the third call, which is not repeated.
    assert.deepEqual(Object.fromEntries(slow.seen), { eth_blockNumber: 1, eth_getCode: 1, eth_call: 1 });
    await Promise.all([...stalledOnce.abandoned, ...stalled.abandoned]);
  } finally {
    await Promise.all([stalledOnce, stalled, slow].map((node) => node.close()));
  }
});

test("a signature check leaves nothing in viem's response cache, which never evicts", async () => {
  // The module is internal to viem, so it is found next to viem's entry: the same instance the verifier uses.
  const { responseCache } = (await import(
    new URL("utils/promise/withCache.js", import.meta.resolve("viem")).href
  )) as { responseCache: Map<string, unknown> };
  const message = "blink";
  const check = {
    address: testAccounts.maker.address,
    message,
    signature: await testAccounts.maker.signMessage({ message }),
  };
  const node = await limitedNode(() => false);
  try {
    // A client that asks for the block number does add an entry, so the count below means something.
    const before = responseCache.size;
    await createPublicClient({ transport: http(node.url) }).getBlockNumber({ cacheTime: 0 });
    assert.equal(responseCache.size, before + 1);
    for (let i = 0; i < 5; i++) assert.deepEqual(await node.verifier.verifyMessage(check), { valid: true, blockNumber: 1n });
    assert.equal(responseCache.size, before + 1);
  } finally {
    await node.close();
  }
});
