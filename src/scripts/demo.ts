import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128f } from "@noble/post-quantum/slh-dsa.js";
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import { PINNED_PAYMENT_RAILS } from "../constants.js";
import { createBlockchainIqPlugin } from "../plugin.js";

/**
 * 100% offline zero-spend demo: spins up local mock BIQ x402 + Solana RPC
 * servers and exercises SolanaAgentKit + 5-layer safeguards + PQ verification.
 */
async function main(): Promise<void> {
  const demoSolanaKeypair = Keypair.generate();
  const demoBaseEvmKey =
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

  const mlKeys = ml_dsa65.keygen(new Uint8Array(32).fill(7));
  const slhKeys = slh_dsa_sha2_128f.keygen(new Uint8Array(48).fill(9));
  const logDigest = `0x${createHash("sha256").update("biq-demo-root").digest("hex")}`;
  const digestBytes = new Uint8Array(Buffer.from(logDigest.slice(2), "hex"));
  const logCtx = new Uint8Array(Buffer.from("BIQ Oracle daily log v1", "utf8"));
  const mlSig = ml_dsa65.sign(digestBytes, mlKeys.secretKey, { context: logCtx });
  const slhSig = slh_dsa_sha2_128f.sign(digestBytes, slhKeys.secretKey, { context: logCtx });

  const catalogPayload = {
    source: "Blockchain IQ",
    x402Version: 2,
    network: PINNED_PAYMENT_RAILS.base.network,
    networkName: "base",
    asset: "USDC",
    priceClasses: { P3: "$0.01", P5: "$0.05" },
    data: [
      {
        id: "catalog",
        method: "GET",
        path: "/api/x402/v1",
        priceClass: "free",
        price: "free",
        title: "Catalog",
        description: "Catalog list",
      },
      {
        id: "brief",
        method: "GET",
        path: "/api/x402/v1/brief",
        priceClass: "P3",
        price: "$0.01",
        title: "Market brief",
        description: "BTC, ETH, SOL, XRP prices and 48h events",
      },
      {
        id: "event-risk",
        method: "GET",
        path: "/api/x402/v1/event-risk",
        priceClass: "P5",
        price: "$0.05",
        title: "Event risk",
        description: "Scheduled macro events",
      },
      {
        id: "oracle-keys",
        method: "GET",
        path: "/api/x402/v1/oracle/keys",
        priceClass: "free",
        price: "free",
        title: "BIQ Signed Oracle public keys",
        description: "ECDSA and post-quantum verification keys",
      },
      {
        id: "oracle-log",
        method: "GET",
        path: "/api/x402/v1/oracle/log/{day}",
        priceClass: "free",
        price: "free",
        title: "BIQ Signed Oracle daily log",
        description: "Daily log with post-quantum root signatures",
      },
    ],
  };

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/x402/v1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(catalogPayload));
      return;
    }
    if (reqUrl.pathname === "/api/x402/v1/oracle/keys") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            scheme: "biq-oracle-hybrid-v1",
            network: "base",
            chainId: 8453,
            verifier: "0x1ab62916a7978d7d700930bc9176533ce16bd330",
            ecdsa: { alg: "ECDSA secp256k1 (EIP-712)", signer: "0x92AACe6225d11efCa7eCc47e247C588C8B4Ef681" },
            postQuantum: {
              scheme: "biq-oracle-hybrid-v1",
              keys: [
                { alg: "ML-DSA-65", keyId: "demo-ml", publicKey: Buffer.from(mlKeys.publicKey).toString("base64") },
                { alg: "SLH-DSA-SHA2-128f", keyId: "demo-slh", publicKey: Buffer.from(slhKeys.publicKey).toString("base64") },
              ],
              reportContext: "BIQ Oracle report v1",
              logContext: "BIQ Oracle daily log v1",
            },
          },
        })
      );
      return;
    }
    if (reqUrl.pathname.startsWith("/api/x402/v1/oracle/log/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            day: "2026-12-14",
            rootSignatures: {
              digest: logDigest,
              context: "BIQ Oracle daily log v1",
              signatures: [
                { alg: "ML-DSA-65", keyId: "demo-ml", signature: Buffer.from(mlSig).toString("base64") },
                { alg: "SLH-DSA-SHA2-128f", keyId: "demo-slh", signature: Buffer.from(slhSig).toString("base64") },
              ],
            },
          },
        })
      );
      return;
    }
    if (reqUrl.pathname === "/api/x402/index.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          sellers: [
            {
              rank: 1,
              payTo: PINNED_PAYMENT_RAILS.base.payTo,
              network: PINNED_PAYMENT_RAILS.base.network,
              grade: "A",
              score: 96,
              uptime7d: 0.99,
            },
          ],
        })
      );
      return;
    }
    if (reqUrl.pathname === "/api/x402/v1/brief") {
      const paymentHeader = req.headers["payment-signature"];
      if (!paymentHeader) {
        const encoded = encodePaymentRequiredHeader({
          x402Version: 2,
          error: "Payment required",
          resource: {
            url: `${reqUrl.origin}/api/x402/v1/brief`,
            description: "Market brief",
            mimeType: "application/json",
          },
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
        });
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": encoded,
        });
        res.end(JSON.stringify({ error: "Payment required" }));
        return;
      }

      const settled = encodePaymentResponseHeader({
        success: true,
        payer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
        transaction: "0xdemo000000000000000000000000000000000000000000000000000000000001",
        network: PINNED_PAYMENT_RAILS.base.network,
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": settled,
      });
      res.end(
        JSON.stringify({
          source: "Blockchain IQ",
          data: {
            asOf: new Date().toISOString(),
            coins: [
              {
                coinId: "solana",
                symbol: "sol",
                price: 54.92,
                change24h: 2.8,
                change7d: -4.1,
                change30d: -11.4,
                marketCapRank: 7,
                priceSource: "biq",
              },
            ],
            events: [
              {
                date: "2026-12-16",
                time: "08:30",
                title: "Producer Price Index (PPI)",
                category: "Macro",
                importance: 3,
              },
            ],
            flags: ["1 high-importance event in the next 48h: Producer Price Index (PPI)"],
          },
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock server failed");
  const baseUrl = `http://127.0.0.1:${address.port}/api/x402/v1`;

  try {
    const wallet = new KeypairWallet(demoSolanaKeypair, "http://127.0.0.1:8899");
    const plugin = createBlockchainIqPlugin({
      evmPrivateKey: demoBaseEvmKey,
      network: "base",
      apiBaseUrl: baseUrl,
      maxUsdcPerCall: 0.05,
      dailyBudgetUsd: 0.25,
      ledgerPath: null,
    });
    const agent = new SolanaAgentKit(wallet, "http://127.0.0.1:8899", {}).use(plugin);

    const guardRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_SOLANA_TRADE_GUARD")!,
      agent,
      { asset: "SOL", actionType: "swap" }
    );
    const vendorRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_X402_VENDOR_GATE")!,
      agent,
      { payTo: PINNED_PAYMENT_RAILS.base.payTo }
    );
    const oracleRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_VERIFY_ORACLE")!,
      agent,
      { mode: "daily-log", day: "2026-12-14" }
    );
    const ledgerRes = await executeAction(
      agent.actions.find((a) => a.name === "BIQ_SPEND_LEDGER")!,
      agent,
      {}
    );

    console.log("=== Offline Demo (0.00 real USDC spent) ===");
    console.log("1) Trade Guard (SOL):", {
      verdict: guardRes.verdict,
      multiplier: guardRes.positionSizeMultiplier,
      reasons: guardRes.reasons,
      costUsd: guardRes.totalCostUsd,
    });
    console.log("2) Vendor Gate:", {
      decision: vendorRes.decision,
      grade: vendorRes.grade,
      score: vendorRes.score,
    });
    console.log("3) Post-Quantum Oracle Log Verification:", {
      verified: oracleRes.verified,
      checks: oracleRes.postQuantumChecks,
    });
    console.log("4) Spend Ledger:", ledgerRes.ledger);
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error("Demo failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
