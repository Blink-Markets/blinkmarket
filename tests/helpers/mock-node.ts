import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicClient, http, type Hex } from "viem";

export type Reply = { result: string } | { error: { code: number; message: string; data?: string } } | { status: number } | "silence";

/** A JSON-RPC endpoint on which the maker has code, and `eth_call` gets what `reply` says. */
export async function mockNode(reply: (call: { to?: string; data: Hex; gas?: Hex }) => Reply) {
  const calls: { to?: string; data: Hex; gas?: Hex }[] = [];
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [{ to?: string; data: Hex; gas?: Hex }] };
      let answer: Reply = { result: "0x60016000" };
      if (method === "eth_call") {
        calls.push(params[0]);
        answer = reply(params[0]);
      }
      if (answer === "silence") return;
      if ("status" in answer) return void response.writeHead(answer.status).end("unavailable");
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    calls,
    publicClient: createPublicClient({ transport: http(url, { retryCount: 0, timeout: 500 }) }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The ways a node words a wallet that does not answer.
export const WORDINGS = [
  { code: 3, message: "execution reverted", data: "0xdeadbeef" },
  { code: -32000, message: "execution reverted" },
  { code: -32015, message: "VM execution error." },
  { code: -32000, message: "invalid opcode: INVALID" },
  { code: -32000, message: "out of gas" },
];
