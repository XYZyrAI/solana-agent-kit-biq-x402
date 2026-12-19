import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { Keypair } from "@solana/web3.js";
import {
  KeypairWallet,
  SolanaAgentKit,
  createVercelAITools,
  executeAction,
} from "solana-agent-kit";
import { PINNED_PAYMENT_RAILS } from "../constants.js";
import { createBlockchainIqPlugin } from "../plugin.js";

test("SolanaAgentKit plugin registers all 8 actions, Vercel AI tools, and executes end-to-end", async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/x402/v1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          source: "Blockchain IQ",
          x402Version: 2,
          network: PINNED_PAYMENT_RAILS.base.network,
          networkName: "base",
          asset: "USDC",
          priceClasses: { P3: "$0.01" },
          data: [
            { id: "sample", method: "GET", path: "/api/x402/v1/sample", priceClass: "free", price: "free", title: "Sample", description: "Free sample" },
            { id: "brief", method: "GET", path: "/api/x402/v1/brief", priceClass: "P3", price: "$0.01", title: "Brief", description: "Market brief" },
          ],
        })
      );
      return;
    }
    if (url.pathname === "/api/x402/v1/sample") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ source: "Blockchain IQ", data: { chain: "btc", transactions: { value: 640000 } } }));
      return;
    }
    if (url.pathname === "/api/x402/v1/brief") {
      if (!req.headers["payment-signature"]) {
        res.writeHead(402, {
          "PAYMENT-REQUIRED": encodePaymentRequiredHeader({
            x402Version: 2,
            resource: { url: url.toString(), description: "Brief", mimeType: "application/json" },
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
      res.writeHead(200, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": encodePaymentResponseHeader({
          success: true,
          payer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
          transaction: "0xpluginMockTx",
          network: PINNED_PAYMENT_RAILS.base.network,
        }),
      });
      res.end(
        JSON.stringify({
          data: {
            asOf: new Date().toISOString(),
            coins: [
              {
                coinId: "solana",
                symbol: "sol",
                price: 55.1,
                change24h: 1.2,
                change7d: 4.5,
                change30d: 10.2,
                marketCapRank: 7,
                priceSource: "biq",
              },
            ],
            events: [],
            flags: [],
          },
        })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server start failed");
  const apiBaseUrl = `http://127.0.0.1:${addr.port}/api/x402/v1`;

  try {
    const wallet = new KeypairWallet(Keypair.generate(), "http://127.0.0.1:8899");
    const plugin = createBlockchainIqPlugin({
      evmPrivateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      network: "base",
      apiBaseUrl,
      ledgerPath: null,
    });

    const agent = new SolanaAgentKit(wallet, "http://127.0.0.1:8899", {}).use(plugin);
    assert.equal(agent.actions.length, 8);

    const vercelTools = createVercelAITools(agent, agent.actions);
    assert.equal(Object.keys(vercelTools).length, 8);

    const catalogRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_CATALOG")!,
      agent,
      {}
    );
    assert.equal(catalogRes.status, "success");
    assert.equal(catalogRes.count, 2);

    const sampleRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_FREE_SAMPLE")!,
      agent,
      {}
    );
    assert.equal(sampleRes.status, "success");
    assert.equal(sampleRes.costUsd, 0);

    const guardRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_SOLANA_TRADE_GUARD")!,
      agent,
      { asset: "SOL", actionType: "swap" }
    );
    assert.equal(guardRes.status, "success");
    assert.equal(guardRes.verdict, "GO");
    assert.equal(guardRes.positionSizeMultiplier, 1.0);

    const ledgerRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_SPEND_LEDGER")!,
      agent,
      {}
    );
    assert.equal(ledgerRes.status, "success");
    assert.equal((ledgerRes.ledger as { spentUsdToday: number }).spentUsdToday, 0.01);
  } finally {
    server.close();
  }
});
