import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128f } from "@noble/post-quantum/slh-dsa.js";
import { privateKeyToAccount } from "viem/accounts";
import {
  evaluateTradeGuard,
  evaluateVendorGate,
  verifyOracleReport,
  verifyPostQuantumSignatures,
} from "../analytics.js";
import { BIQ_ORACLE_CONFIG } from "../constants.js";
import type { BriefResponseData, OracleKeyMaterial } from "../types.js";

function makeBrief(overrides?: Partial<BriefResponseData>): BriefResponseData {
  return {
    asOf: "2026-12-15T12:00:00.000Z",
    coins: [
      {
        coinId: "solana",
        symbol: "sol",
        price: 55.2,
        change24h: 1.4,
        change7d: 3.1,
        change30d: 8.5,
        marketCapRank: 7,
        priceSource: "biq",
      },
    ],
    events: [],
    flags: [],
    ...overrides,
  };
}

test("evaluateTradeGuard outputs GO, CAUTION, and HOLD with deterministic sizing", () => {
  const nowMs = Date.parse("2026-12-15T12:15:00.000Z");

  // 1. Healthy aligned trend -> GO (1.0x)
  const go = evaluateTradeGuard({
    input: { asset: "SOL", actionType: "swap" },
    brief: makeBrief(),
    totalCostUsd: 0.01,
    settlements: [],
    nowMs,
  });
  assert.equal(go.verdict, "GO");
  assert.equal(go.positionSizeMultiplier, 1.0);

  // 2. Opposing bounce (+3.2% 24h vs -12% 30d) -> CAUTION (0.5x)
  const caution = evaluateTradeGuard({
    input: { asset: "SOL", actionType: "swap" },
    brief: makeBrief({
      coins: [
        {
          coinId: "solana",
          symbol: "sol",
          price: 55.2,
          change24h: 3.2,
          change7d: -4.0,
          change30d: -12.0,
          marketCapRank: 7,
          priceSource: "biq",
        },
      ],
    }),
    totalCostUsd: 0.01,
    settlements: [],
    nowMs,
  });
  assert.equal(caution.verdict, "CAUTION");
  assert.equal(caution.positionSizeMultiplier, 0.5);

  // 3. Tier-1 macro release during leverage entry -> HOLD (0.0x)
  const holdEvent = evaluateTradeGuard({
    input: { asset: "SOL", actionType: "leverage" },
    brief: makeBrief({
      events: [{ date: "2026-12-15", time: "14:00", title: "FOMC Rate Decision", category: "Monetary", importance: 3 }],
    }),
    totalCostUsd: 0.01,
    settlements: [],
    nowMs,
  });
  assert.equal(holdEvent.verdict, "HOLD");
  assert.equal(holdEvent.positionSizeMultiplier, 0.0);

  // 4. Stale snapshot -> HOLD (0.0x)
  const stale = evaluateTradeGuard({
    input: { asset: "SOL", maxStalenessHours: 2 },
    brief: makeBrief({ asOf: "2026-12-15T06:00:00.000Z" }),
    totalCostUsd: 0.01,
    settlements: [],
    nowMs,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.verdict, "HOLD");

  // 5. Paused USDC contract -> HOLD (0.0x)
  const pausedUsdc = evaluateTradeGuard({
    input: { asset: "SOL" },
    brief: makeBrief(),
    stablecoins: [
      {
        chain: "base",
        token: "USDC",
        contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        asOfDay: "2026-12-15",
        totalSupply: 4_000_000_000,
        supplyChange: { d1: 0, d7: 0, d30: 0 },
        paused: true,
        refreshedAt: "2026-12-15T12:00:00Z",
      },
    ],
    totalCostUsd: 0.03,
    settlements: [],
    nowMs,
  });
  assert.equal(pausedUsdc.verdict, "HOLD");
});

test("evaluateVendorGate classifies Grade A, Grade B, and failing/missing sellers", () => {
  const allow = evaluateVendorGate({
    payTo: "0x1111",
    network: "eip155:8453",
    record: { payTo: "0x1111", network: "eip155:8453", grade: "A", score: 96, uptime7d: 0.99 },
    costUsd: 0,
    settlement: null,
  });
  assert.equal(allow.decision, "ALLOW");

  const caution = evaluateVendorGate({
    payTo: "0x2222",
    network: "eip155:8453",
    record: { payTo: "0x2222", network: "eip155:8453", grade: "B", score: 72, uptime7d: 0.9 },
    costUsd: 0,
    settlement: null,
  });
  assert.equal(caution.decision, "CAUTION");

  const block = evaluateVendorGate({
    payTo: "0x3333",
    network: "eip155:8453",
    record: { payTo: "0x3333", network: "eip155:8453", grade: "D", score: 45, uptime7d: 0.5 },
    costUsd: 0,
    settlement: null,
  });
  assert.equal(block.decision, "BLOCK");

  const missing = evaluateVendorGate({
    payTo: "0x4444",
    network: "eip155:8453",
    record: null,
    costUsd: 0,
    settlement: null,
  });
  assert.equal(missing.decision, "BLOCK");
});

test("verifyOracleReport and verifyPostQuantumSignatures verify hybrid EIP-712 + ML-DSA-65 + SLH-DSA signatures", async () => {
  const signerAccount = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  );
  const mlKeys = ml_dsa65.keygen(new Uint8Array(32).fill(3));
  const slhKeys = slh_dsa_sha2_128f.keygen(new Uint8Array(48).fill(5));

  const digestHex = `0x${createHash("sha256").update("biq-oracle-test").digest("hex")}`;
  const digestBytes = new Uint8Array(Buffer.from(digestHex.slice(2), "hex"));
  const ctx = new Uint8Array(Buffer.from(BIQ_ORACLE_CONFIG.reportContext, "utf8"));
  const mlSig = ml_dsa65.sign(digestBytes, mlKeys.secretKey, { context: ctx });
  const slhSig = slh_dsa_sha2_128f.sign(digestBytes, slhKeys.secretKey, { context: ctx });

  const nowSec = Math.floor(Date.now() / 1000);
  const report = {
    feedId: `0x${"11".repeat(32)}`,
    value: "6250000000000",
    decimals: 8,
    observedAt: String(nowSec - 60),
    expiresAt: String(nowSec + 3600),
    metaHash: `0x${"22".repeat(32)}`,
  };

  const signature = await signerAccount.signTypedData({
    domain: {
      name: "BIQ Oracle",
      version: "1",
      chainId: BIQ_ORACLE_CONFIG.chainId,
      verifyingContract: BIQ_ORACLE_CONFIG.verifier,
    },
    types: {
      Report: [
        { name: "feedId", type: "bytes32" },
        { name: "value", type: "int256" },
        { name: "decimals", type: "uint8" },
        { name: "observedAt", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
        { name: "metaHash", type: "bytes32" },
      ],
    },
    primaryType: "Report",
    message: {
      feedId: report.feedId as `0x${string}`,
      value: BigInt(report.value),
      decimals: report.decimals,
      observedAt: BigInt(report.observedAt),
      expiresAt: BigInt(report.expiresAt),
      metaHash: report.metaHash as `0x${string}`,
    },
  });

  const oracleKeys: OracleKeyMaterial = {
    scheme: "biq-oracle-hybrid-v1",
    network: "base",
    chainId: BIQ_ORACLE_CONFIG.chainId,
    verifier: BIQ_ORACLE_CONFIG.verifier,
    ecdsa: { alg: "ECDSA", signer: signerAccount.address },
    postQuantum: {
      scheme: "biq-oracle-hybrid-v1",
      keys: [
        { alg: "ML-DSA-65", keyId: "k-ml", publicKey: Buffer.from(mlKeys.publicKey).toString("base64") },
        { alg: "SLH-DSA-SHA2-128f", keyId: "k-slh", publicKey: Buffer.from(slhKeys.publicKey).toString("base64") },
      ],
      reportContext: BIQ_ORACLE_CONFIG.reportContext,
      logContext: BIQ_ORACLE_CONFIG.logContext,
    },
  };

  const ok = await verifyOracleReport({
    report,
    signature,
    oracleKeys,
    digest: digestHex,
    pqSignatures: [
      { alg: "ML-DSA-65", keyId: "k-ml", signature: Buffer.from(mlSig).toString("base64") },
      { alg: "SLH-DSA-SHA2-128f", keyId: "k-slh", signature: Buffer.from(slhSig).toString("base64") },
    ],
  });
  assert.equal(ok.verified, true);
  assert.equal(ok.ecdsaSignerMatches, true);
  assert.equal(ok.postQuantumVerified, true);
  assert.equal(ok.expired, false);

  // Tampered digest must fail PQ check
  const tampered = verifyPostQuantumSignatures({
    digestHex: `0x${"ff".repeat(32)}`,
    context: BIQ_ORACLE_CONFIG.reportContext,
    signatures: [{ alg: "ML-DSA-65", keyId: "k-ml", signature: Buffer.from(mlSig).toString("base64") }],
    keys: oracleKeys.postQuantum.keys,
  });
  assert.equal(tampered.allValid, false);
});
