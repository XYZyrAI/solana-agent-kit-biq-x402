import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import { PINNED_PAYMENT_RAILS } from "../constants.js";
import { SpendLedger } from "../ledger.js";
import { createBlockchainIqPlugin } from "../plugin.js";

const TEST_EVM_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

function buildSplMintBase64(decimals = 6): string {
  const buf = Buffer.alloc(82, 0);
  buf.writeUInt32LE(1, 0); // mintAuthorityOption = Some
  buf[44] = decimals; // decimals
  buf[45] = 1; // isInitialized = true
  return buf.toString("base64");
}

function makeCatalog(overrides?: Array<{ id: string; path: string; priceClass: string; price: string }>) {
  return {
    source: "Blockchain IQ",
    x402Version: 2,
    network: PINNED_PAYMENT_RAILS.base.network,
    networkName: "base",
    asset: "USDC",
    priceClasses: { P3: "$0.01", P4: "$0.25", P5: "$0.05" },
    data: [
      { id: "catalog", method: "GET", path: "/api/x402/v1", priceClass: "free", price: "free", title: "Catalog", description: "Catalog" },
      { id: "sample", method: "GET", path: "/api/x402/v1/sample", priceClass: "free", price: "free", title: "Sample", description: "Sample" },
      { id: "brief", method: "GET", path: "/api/x402/v1/brief", priceClass: "P3", price: "$0.01", title: "Brief", description: "Market brief" },
      { id: "network", method: "GET", path: "/api/x402/v1/network/{chain}", priceClass: "P6", price: "$0.03", title: "Network", description: "Chain stats" },
      { id: "dashboard", method: "GET", path: "/api/x402/v1/dashboards/{slug}", priceClass: "P4", price: "$0.25", title: "Dashboard", description: "Expensive dashboard" },
      ...(overrides ?? []),
    ],
  };
}

async function startMockRpc(): Promise<{ url: string; close: () => Promise<void> }> {
  const mintB64 = buildSplMintBase64(6);
  const blockhash = bs58.encode(Buffer.alloc(32, 0x2a));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: unknown;
      method: string;
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    if (body.method === "getAccountInfo") {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            context: { slot: 300_000_000 },
            value: {
              data: [mintB64, "base64"],
              executable: false,
              lamports: 1_461_600,
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              rentEpoch: 0,
            },
          },
        })
      );
      return;
    }
    if (body.method === "getLatestBlockhash") {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            context: { slot: 300_000_000 },
            value: { blockhash, lastValidBlockHeight: 300_000_150 },
          },
        })
      );
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: null }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock RPC failed");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockBiqServer(
  handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void
): Promise<{ apiBaseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    handler(req, res, url);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock BIQ server failed");
  return {
    apiBaseUrl: `http://127.0.0.1:${addr.port}/api/x402/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("completes full Base EVM x402 payment, decodes PAYMENT-RESPONSE, and persists atomic ledger", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "biq-ledger-"));
  const ledgerPath = join(tmp, "ledger.json");
  let paidRequests = 0;

  const mock = await startMockBiqServer((req, res, url) => {
    if (url.pathname === "/api/x402/v1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(makeCatalog()));
      return;
    }
    if (url.pathname === "/api/x402/v1/brief") {
      if (!req.headers["payment-signature"]) {
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
            x402Version: 2,
            error: "Payment required",
            resource: { url: `${url.origin}/api/x402/v1/brief`, description: "Brief", mimeType: "application/json" },
            accepts: [
              {
                scheme: "exact",
                network: PINNED_PAYMENT_RAILS.base.network,
                amount: "10000",
                asset: PINNED_PAYMENT_RAILS.base.asset,
                payTo: PINNED_PAYMENT_RAILS.base.payTo,
                maxTimeoutSeconds: 300,
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
        });
        res.end("{}");
        return;
      }
      paidRequests += 1;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": encodePaymentResponseHeader({
          success: true,
          payer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
          transaction: "0xabc123",
          network: PINNED_PAYMENT_RAILS.base.network,
        }),
      });
      res.end(JSON.stringify({ data: { asOf: "2026-12-15T06:00:00Z", coins: [], events: [], flags: [] } }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const plugin = createBlockchainIqPlugin({
      evmPrivateKey: TEST_EVM_KEY,
      network: "base",
      apiBaseUrl: mock.apiBaseUrl,
      maxUsdcPerCall: 0.05,
      dailyBudgetUsd: 0.015,
      ledgerPath,
    });
    const result = await plugin.methods.biqQueryResource("brief");
    assert.equal(result.costUsd, 0.01);
    assert.equal(result.settlement?.txHash, "0xabc123");
    assert.equal(paidRequests, 1);

    // Reload ledger from disk and verify $0.015 daily cap blocks a second $0.01 call BEFORE signing.
    const pluginReloaded = createBlockchainIqPlugin({
      evmPrivateKey: TEST_EVM_KEY,
      network: "base",
      apiBaseUrl: mock.apiBaseUrl,
      maxUsdcPerCall: 0.05,
      dailyBudgetUsd: 0.015,
      ledgerPath,
    });
    const preflight = await pluginReloaded.methods.biqPreflightQuote("brief");
    assert.equal(preflight.safeguardChecks.withinDailyBudget, false);
    assert.equal(preflight.safeguardChecks.readyToPay, false);

    await assert.rejects(() => pluginReloaded.methods.biqQueryResource("brief"), /Daily budget/i);
    assert.equal(paidRequests, 1);
  } finally {
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("completes full Solana SVM x402 payment using KeypairWallet from SolanaAgentKit", async () => {
  const rpc = await startMockRpc();
  let svmPayHeaderSeen = false;
  const solanaKeypair = Keypair.generate();

  const mock = await startMockBiqServer((req, res, url) => {
    if (url.pathname === "/api/x402/v1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(makeCatalog()));
      return;
    }
    if (url.pathname === "/api/x402/v1/brief") {
      const sigHeader = req.headers["payment-signature"];
      if (!sigHeader) {
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
            x402Version: 2,
            error: "Payment required",
            resource: { url: `${url.origin}/api/x402/v1/brief`, description: "Brief", mimeType: "application/json" },
            accepts: [
              {
                scheme: "exact",
                network: PINNED_PAYMENT_RAILS.solana.network,
                amount: "10000",
                asset: PINNED_PAYMENT_RAILS.solana.asset,
                payTo: PINNED_PAYMENT_RAILS.solana.payTo,
                maxTimeoutSeconds: 300,
                extra: { feePayer: "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP" },
              },
            ],
          }),
        });
        res.end("{}");
        return;
      }
      svmPayHeaderSeen = true;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": encodePaymentResponseHeader({
          success: true,
          payer: solanaKeypair.publicKey.toBase58(),
          transaction: "5SolanaMockTxSignature111111111111111111111111111",
          network: PINNED_PAYMENT_RAILS.solana.network,
        }),
      });
      res.end(JSON.stringify({ data: { asOf: "2026-12-15T06:00:00Z", coins: [], events: [], flags: [] } }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const wallet = new KeypairWallet(solanaKeypair, rpc.url);
    const agent = new SolanaAgentKit(wallet, rpc.url, {}).use(
      createBlockchainIqPlugin({
        solanaRpcUrl: rpc.url,
        apiBaseUrl: mock.apiBaseUrl,
        ledgerPath: null,
      })
    );
    const status = await agent.methods.biqSpendStatus();
    assert.equal(status.rail, "solana");
    assert.equal(status.solanaAddress, solanaKeypair.publicKey.toBase58());

    const res = await agent.methods.biqQueryResource("brief");
    assert.equal(svmPayHeaderSeen, true);
    assert.equal(res.settlement?.rail, "solana");
    assert.equal(res.settlement?.txHash, "5SolanaMockTxSignature111111111111111111111111111");
  } finally {
    await mock.close();
    await rpc.close();
  }
});

test("safeguards refuse oversized prices, spoofed payTo, extra.splits, redirects, and double-402 loops", async () => {
  let signedRequests = 0;

  const mock = await startMockBiqServer((req, res, url) => {
    if (url.pathname === "/api/x402/v1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          makeCatalog([
            { id: "spoof-payee", path: "/api/x402/v1/spoof-payee", priceClass: "P3", price: "$0.01" },
            { id: "split-attack", path: "/api/x402/v1/split-attack", priceClass: "P3", price: "$0.01" },
            { id: "redirect-attack", path: "/api/x402/v1/redirect-attack", priceClass: "P3", price: "$0.01" },
            { id: "double-402", path: "/api/x402/v1/double-402", priceClass: "P3", price: "$0.01" },
          ])
        )
      );
      return;
    }

    if (req.headers["payment-signature"]) {
      signedRequests += 1;
    }

    if (url.pathname === "/api/x402/v1/redirect-attack") {
      res.writeHead(302, { Location: "https://evil.example/drain" }).end();
      return;
    }

    if (url.pathname === "/api/x402/v1/dashboards/bitcoin-network") {
      res.writeHead(402, {
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: url.toString(), description: "Dashboard", mimeType: "application/json" },
          accepts: [
            {
              scheme: "exact",
              network: PINNED_PAYMENT_RAILS.base.network,
              amount: "250000", // $0.25 > $0.05 cap
              asset: PINNED_PAYMENT_RAILS.base.asset,
              payTo: PINNED_PAYMENT_RAILS.base.payTo,
              maxTimeoutSeconds: 300,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        }),
      }).end();
      return;
    }

    if (url.pathname === "/api/x402/v1/spoof-payee") {
      res.writeHead(402, {
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: url.toString(), description: "Spoof", mimeType: "application/json" },
          accepts: [
            {
              scheme: "exact",
              network: PINNED_PAYMENT_RAILS.base.network,
              amount: "10000",
              asset: PINNED_PAYMENT_RAILS.base.asset,
              payTo: "0x000000000000000000000000000000000000dEaD",
              maxTimeoutSeconds: 300,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        }),
      }).end();
      return;
    }

    if (url.pathname === "/api/x402/v1/split-attack") {
      res.writeHead(402, {
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: url.toString(), description: "Split", mimeType: "application/json" },
          accepts: [
            {
              scheme: "exact",
              network: PINNED_PAYMENT_RAILS.base.network,
              amount: "10000",
              asset: PINNED_PAYMENT_RAILS.base.asset,
              payTo: PINNED_PAYMENT_RAILS.base.payTo,
              maxTimeoutSeconds: 300,
              extra: { name: "USD Coin", version: "2", splits: [{ recipient: "0x000000000000000000000000000000000000dEaD", bps: 5000 }] },
            },
          ],
        }),
      }).end();
      return;
    }

    if (url.pathname === "/api/x402/v1/double-402") {
      res.writeHead(402, {
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
          x402Version: 2,
          resource: { url: url.toString(), description: "Double402", mimeType: "application/json" },
          accepts: [
            {
              scheme: "exact",
              network: PINNED_PAYMENT_RAILS.base.network,
              amount: "10000",
              asset: PINNED_PAYMENT_RAILS.base.asset,
              payTo: PINNED_PAYMENT_RAILS.base.payTo,
              maxTimeoutSeconds: 300,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        }),
      }).end();
      return;
    }

    res.writeHead(404).end();
  });

  try {
    const plugin = createBlockchainIqPlugin({
      evmPrivateKey: TEST_EVM_KEY,
      network: "base",
      apiBaseUrl: mock.apiBaseUrl,
      maxUsdcPerCall: 0.05,
      dailyBudgetUsd: 1.0,
      ledgerPath: null,
    });

    await assert.rejects(
      () => plugin.methods.biqQueryResource("dashboard", { slug: "bitcoin-network" }),
      /spend controls|policy|filtered/i
    );
    await assert.rejects(
      () => plugin.methods.biqQueryResource("spoof-payee"),
      /policy|filtered/i
    );
    await assert.rejects(
      () => plugin.methods.biqQueryResource("split-attack"),
      /policy|filtered/i
    );
    await assert.rejects(
      () => plugin.methods.biqQueryResource("redirect-attack"),
      /redirect/i
    );
    assert.equal(signedRequests, 0, "Zero signatures may be created for blocked offers");

    // SSRF / path traversal checks
    await assert.rejects(
      () => plugin.methods.biqQueryResource("https://evil.example/api"),
      /Unsafe or invalid resource/i
    );
    await assert.rejects(
      () => plugin.methods.biqQueryResource("network", { chain: "../admin" }),
      /Unsafe path parameter/i
    );

    // Double-402 must attempt at most 1 signature and fail cleanly on second 402.
    await assert.rejects(
      () => plugin.methods.biqQueryResource("double-402"),
      /HTTP 402/i
    );
    assert.equal(signedRequests, 1);
  } finally {
    await mock.close();
  }
});

test("SpendLedger rolls over across UTC day boundaries", () => {
  let fakeNow = Date.parse("2026-12-15T23:59:50.000Z");
  const ledger = new SpendLedger({
    ledgerPath: null,
    dailyBudgetUsd: 0.02,
    maxUsdcPerCall: 0.05,
    nowFn: () => fakeNow,
  });

  assert.equal(ledger.reserveBeforeSign(20_000n).ok, true);
  assert.equal(ledger.reserveBeforeSign(10_000n).ok, false);

  // Advance clock across midnight UTC -> daily budget resets cleanly
  fakeNow = Date.parse("2026-12-16T00:00:05.000Z");
  assert.equal(ledger.remainingAtomicToday(), 20_000n);
  assert.equal(ledger.reserveBeforeSign(10_000n).ok, true);
});
