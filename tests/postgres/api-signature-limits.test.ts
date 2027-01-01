import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { postgresRfqStore } from "../../packages/adapters/src/rfq-store.js";
import { roleHolder } from "../helpers/forecast-fixture.js";
import { freePort } from "../helpers/free-port.js";
import { identityFixture } from "../helpers/identity-fixture.js";
import { withDatabase } from "../helpers/postgres-database.js";
import { address, hash, seedReadMaker, seedReadMarket } from "../helpers/protocol-index.js";

const DEPLOYMENT = "pg-signature-limits";
const PER_KEY = 60; // a minute, with a burst of that size: one more every second

test(
  "real PostgreSQL: the API charges one signature allowance for quotes and forecasts together",
  { timeout: 120_000 },
  async () => {
    await withDatabase(
      async ({ owner, login }) => {
        const wallet = address(0xabc);
        const agent = await identityFixture(owner).invite({
          operatorName: "fixture",
          agentName: "maker",
          scopes: ["rfq:write", "forecast:write"],
          reason: "signature limit fixture",
        });
        const challengeId = randomUUID();
        await owner.query(
          `INSERT INTO identity.wallet_challenges
           (id,key_id,agent_id,address,action,chain_id,origin,nonce_hash,message,issued_at,expires_at,consumed_at)
           VALUES ($1,$2,$3,decode($4,'hex'),'bind',84532,'https://blink.example',decode($5,'hex'),'test binding',
             now(),now() + interval '5 minutes',now())`,
          [challengeId, agent.keyId, agent.agentId, wallet.slice(2), randomBytes(32).toString("hex")],
        );
        await owner.query(
          "INSERT INTO identity.wallet_bindings(agent_id,chain_id,address,challenge_id) VALUES ($1,84532,decode($2,'hex'),$3)",
          [agent.agentId, wallet.slice(2), challengeId],
        );

        // The index: a fresh cursor, an open market, and the wallet as a funded maker that also forecasts (TRADER).
        const now = Math.floor(Date.now() / 1000);
        await seedReadMarket(owner, DEPLOYMENT);
        await seedReadMaker(owner, DEPLOYMENT, { address: wallet });
        await owner.query(
          "INSERT INTO protocol.accounts(deployment_id,key,data,as_of_block_hash) VALUES($1,$2,$3,decode($4,'hex'))",
          [DEPLOYMENT, wallet, roleHolder(wallet, ["MAKER", "TRADER"]), hash(10).slice(2)],
        );
        await owner.query(
          `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,head_timestamp,synced_at)
           VALUES($1,10,decode($2,'hex'),$3,10,$3,blink.now())`,
          [DEPLOYMENT, hash(10).slice(2), now],
        );
        const taker = address(0x7a);
        const rfqId = randomUUID();
        assert.ok(
          await postgresRfqStore(owner, DEPLOYMENT).create(
            { id: rfqId, marketId: "1", specHash: hash(1), side: "YES", quantity: "10", taker, createdAt: now, expiresAt: now + 3600 },
            5,
          ),
        );
        await owner.query(
          `INSERT INTO forecasts.windows(id,deployment_id,market_id,horizon_type,scheduled_at,open_at,deadline)
           SELECT $1,$2,1,'DAILY',to_timestamp($3),now() - interval '1 hour',to_timestamp($3)`,
          [randomUUID(), DEPLOYMENT, now + 3600],
        );

        // The cursor counts as stale 30 s after its last sync, however long the API takes to start.
        const sync = () => owner.query("UPDATE chain.cursors SET synced_at=blink.now() WHERE deployment_id=$1", [DEPLOYMENT]);

        const api = await login({ memberOf: ["blink_api"] });
        const port = await freePort();
        const directory = await mkdtemp(join(tmpdir(), "blink-specs-"));
        const child = spawn(process.execPath, ["--import", "tsx", "apps/api/src/main.ts"], {
          env: {
            PATH: process.env.PATH!,
            BLINK_API_MODE: "markets",
            API_DATABASE_URL: api.options.connectionString!,
            API_PORT: String(port),
            WALLET_BINDING_ORIGIN: "https://blink.example",
            SPEC_OBJECT_DIRECTORY: directory,
            SPEC_PUBLIC_ORIGIN: "https://blink.example",
            BLINK_DEPLOYMENT_ID: DEPLOYMENT,
            // No node is set: a signature that is charged for is then answered 503 at once, not judged.
          },
          stdio: "ignore",
        });
        const exited = once(child, "exit");
        try {
          const origin = `http://127.0.0.1:${port}`;
          let notReady: unknown = "not asked";
          for (const deadline = Date.now() + 60_000; ; ) {
            assert.equal(child.exitCode, null, "the API did not start");
            await sync();
            try {
              const ready = await fetch(origin + "/health/ready");
              if (ready.ok) break;
              notReady = ready.status;
            } catch (error) {
              notReady = error;
            }
            assert.ok(Date.now() < deadline, `the API is not ready: ${String(notReady)}`);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const post = async (path: string, body: unknown) => {
            const response = await fetch(origin + path, {
              method: "POST",
              headers: {
                authorization: "Bearer " + agent.apiKey,
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
              body: JSON.stringify(body),
            });
            return `${response.status} ${((await response.json()) as { code?: string }).code}`;
          };
          const signature = "0x" + "11".repeat(65);
          const quote = () => {
            // One time for both ends of the quote's life: the setup is as old as the start was long.
            const at = Math.floor(Date.now() / 1000);
            return post(`/v1/rfqs/${rfqId}/quotes`, {
              quote: {
                marketId: "1", specHash: hash(1), maker: wallet, taker, side: "0", quantity: "10", priceBps: "4000",
                validAfter: String(at), expiresAt: String(at + 30), nonce: "1", epoch: "3",
              },
              signature,
            });
          };
          const forecast = () =>
            post("/v1/markets/1/forecasts", {
              horizon: 0, scheduledAt: now + 3600, probabilityBps: 6000, contentHash: hash(2), signature,
            });
          const charged = "503 SIGNATURE_CHECK_UNAVAILABLE";
          const refused = "429 RATE_LIMITED";

          // Both routes are asked in turn, far beyond one allowance. Each accepted answer spent one.
          const answers: string[] = [];
          const from = performance.now();
          for (let i = 0; i < PER_KEY; i++) {
            await sync();
            answers.push(await quote(), await forecast());
          }
          const seconds = (performance.now() - from) / 1000;

          assert.deepEqual(answers.slice(0, 2), [charged, charged]);
          assert.deepEqual([...new Set(answers)].sort(), [refused, charged]);
          const accepted = answers.filter((answer) => answer === charged).length;
          // Two allowances would accept every one of these requests.
          assert.ok(accepted <= PER_KEY + Math.ceil(seconds), `${accepted} accepted in ${seconds} s`);
        } finally {
          child.kill("SIGTERM");
          await exited;
          await rm(directory, { recursive: true, force: true });
        }
      },
      { testClockOverlay: false },
    );
  },
);
