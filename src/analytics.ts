import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128f } from "@noble/post-quantum/slh-dsa.js";
import { recoverTypedDataAddress } from "viem";
import { BIQ_ORACLE_CONFIG } from "./constants.js";
import type {
  BriefResponseData,
  EventRiskResponseData,
  NetworkActivityResponseData,
  OracleKeyMaterial,
  OraclePqSignature,
  OracleReportInput,
  OracleVerificationResult,
  SettlementReceipt,
  StablecoinSnapshot,
  TradeGuardInput,
  TradeGuardResult,
  VendorGateResult,
  X402SellerRecord,
} from "./types.js";

const REPORT_TYPES = {
  Report: [
    { name: "feedId", type: "bytes32" },
    { name: "value", type: "int256" },
    { name: "decimals", type: "uint8" },
    { name: "observedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "metaHash", type: "bytes32" },
  ],
} as const;

const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL_RE = /^-?\d{1,78}$/;

/**
 * Evaluates a planned Solana swap, leverage trade, or treasury rebalance
 * using Blockchain IQ's Market Brief (+ optional Event Risk, Solana Network
 * Pulse, and Circle Stablecoin Risk) to emit a deterministic GO / CAUTION / HOLD
 * decision and position size multiplier.
 */
export function evaluateTradeGuard(params: {
  input: TradeGuardInput;
  brief: BriefResponseData;
  eventRisk?: EventRiskResponseData | null;
  solanaNetwork?: NetworkActivityResponseData | null;
  stablecoins?: StablecoinSnapshot[] | null;
  totalCostUsd: number;
  settlements: SettlementReceipt[];
  nowMs?: number;
}): TradeGuardResult {
  const nowMs = params.nowMs ?? Date.now();
  const actionType = params.input.actionType ?? "swap";
  const maxStalenessHours = params.input.maxStalenessHours ?? 2;
  const assetKey = params.input.asset.trim().toLowerCase();

  const asOfMs = Date.parse(params.brief.asOf);
  const ageHours = Number.isFinite(asOfMs) ? (nowMs - asOfMs) / 3_600_000 : Number.POSITIVE_INFINITY;
  const stale = !Number.isFinite(ageHours) || ageHours > maxStalenessHours;

  const coin =
    params.brief.coins.find(
      (c) => c.symbol.toLowerCase() === assetKey || c.coinId.toLowerCase() === assetKey
    ) ?? null;

  const reasons: string[] = [];
  const eventWarnings: string[] = [];
  let holdTriggered = false;
  let cautionTriggered = false;

  if (stale) {
    holdTriggered = true;
    reasons.push(
      `HOLD: BIQ market brief snapshot (${params.brief.asOf}) exceeds ${maxStalenessHours}h freshness window`
    );
  }

  if (!coin) {
    cautionTriggered = true;
    reasons.push(
      `CAUTION: Asset "${params.input.asset}" is not in the core 4-coin BIQ brief; applying macro/event overlay only`
    );
  } else {
    const c24 = coin.change24h;
    const c7 = coin.change7d;
    const c30 = coin.change30d;

    if (c24 !== null && c7 !== null && c30 !== null) {
      if (c24 > 1.5 && c30 < -5) {
        cautionTriggered = true;
        reasons.push(
          `CAUTION: Opposing trend for ${coin.symbol.toUpperCase()} (24h +${c24.toFixed(2)}% vs 30d ${c30.toFixed(2)}% downtrend — potential counter-trend bounce)`
        );
      } else if (c24 < -5 && c7 < -10) {
        cautionTriggered = true;
        reasons.push(
          `CAUTION: Sharp selloff for ${coin.symbol.toUpperCase()} (24h ${c24.toFixed(2)}%, 7d ${c7.toFixed(2)}%)`
        );
      }
    }
    if (c24 !== null && Math.abs(c24) >= 8 && actionType === "leverage") {
      holdTriggered = true;
      reasons.push(
        `HOLD: High 24h volatility (${c24.toFixed(2)}%) makes leverage entry unsafe without reduced size`
      );
    }
  }

  // Analyze 48h brief events & flags
  for (const flag of params.brief.flags ?? []) {
    eventWarnings.push(flag);
  }
  const highImportanceBriefEvents = (params.brief.events ?? []).filter((e) => e.importance >= 3);
  if (highImportanceBriefEvents.length > 0) {
    const names = highImportanceBriefEvents.map((e) => `${e.title} (${e.date}${e.time ? ` ${e.time} ET` : ""})`).join("; ");
    eventWarnings.push(`High-importance 48h event(s): ${names}`);
    if (actionType === "leverage") {
      holdTriggered = true;
      reasons.push(`HOLD: High-importance macro/crypto event within 48h (${names})`);
    } else {
      cautionTriggered = true;
      reasons.push(`CAUTION: High-importance event within 48h (${names})`);
    }
  }

  if (params.eventRisk) {
    const high = params.eventRisk.events.filter((e) => e.importance >= 3);
    if (high.length > 0) {
      const titles = high.slice(0, 3).map((e) => `${e.title} (${e.date})`).join(", ");
      eventWarnings.push(`${high.length} importance-3 event(s) in next ${params.eventRisk.days}d: ${titles}`);
      cautionTriggered = true;
      reasons.push(`CAUTION: ${high.length} Tier-1 release(s) scheduled over next ${params.eventRisk.days}d (${titles})`);
    }
  }

  let solanaPulseSummary: string | null = null;
  if (params.solanaNetwork) {
    const metrics = params.solanaNetwork.metrics ?? [];
    const txMetric = metrics.find((m) => m.panelSlug.includes("transaction")) ?? metrics[0];
    if (txMetric) {
      solanaPulseSummary = `${params.solanaNetwork.title}: ${txMetric.title} ${txMetric.change7dPct >= 0 ? "+" : ""}${txMetric.change7dPct.toFixed(2)}% 7d`;
      if (txMetric.change7dPct <= -20) {
        cautionTriggered = true;
        reasons.push(`CAUTION: Solana weekly activity dropped ${txMetric.change7dPct.toFixed(2)}%`);
      }
    } else {
      solanaPulseSummary = `${params.solanaNetwork.title} refreshed ${params.solanaNetwork.refreshedAt}`;
    }
  }

  let stablecoinSafetySummary: string | null = null;
  if (params.stablecoins && params.stablecoins.length > 0) {
    const pausedCoins = params.stablecoins.filter((s) => s.paused);
    const gapped = params.stablecoins.filter((s) => (s.openGaps ?? 0) > 0);
    if (pausedCoins.length > 0) {
      holdTriggered = true;
      reasons.push(
        `HOLD: Stablecoin contract PAUSED on ${pausedCoins.map((s) => `${s.token}/${s.chain}`).join(", ")}`
      );
    }
    const baseUsdc = params.stablecoins.find((s) => s.chain === "base" && s.token === "USDC");
    const ethUsdc = params.stablecoins.find((s) => s.chain === "ethereum" && s.token === "USDC");
    const ref = baseUsdc ?? ethUsdc ?? params.stablecoins[0];
    stablecoinSafetySummary = `${ref.token} (${ref.chain}): paused=${ref.paused}, 7d supply delta=${ref.supplyChange.d7.toLocaleString("en-US", { maximumFractionDigits: 0 })}, openGaps=${gapped.length}`;
  }

  const verdict: "GO" | "CAUTION" | "HOLD" = holdTriggered
    ? "HOLD"
    : cautionTriggered
      ? "CAUTION"
      : "GO";
  const positionSizeMultiplier: 1.0 | 0.5 | 0.0 =
    verdict === "HOLD" ? 0.0 : verdict === "CAUTION" ? 0.5 : 1.0;

  if (reasons.length === 0) {
    reasons.push("GO: Snapshot fresh, no opposing trend shock or Tier-1 macro blackout flagged");
  }

  return {
    asset: params.input.asset.toUpperCase(),
    actionType,
    verdict,
    positionSizeMultiplier,
    asOf: params.brief.asOf,
    stale,
    assetSnapshot: coin,
    reasons,
    eventWarnings: Array.from(new Set(eventWarnings)),
    solanaPulseSummary,
    stablecoinSafetySummary,
    totalCostUsd: params.totalCostUsd,
    settlements: params.settlements,
  };
}

/**
 * Evaluates whether an external x402 seller meets minimum protocol conformance
 * and 7-day uptime thresholds before a Solana agent sends USDC to it.
 */
export function evaluateVendorGate(params: {
  payTo: string;
  network: string;
  record: X402SellerRecord | null;
  minScore?: number;
  minUptime7d?: number;
  costUsd: number;
  settlement: SettlementReceipt | null;
}): VendorGateResult {
  const minScore = params.minScore ?? 75;
  const minUptime = params.minUptime7d ?? 0.85;
  const reasons: string[] = [];

  if (!params.record) {
    return {
      payTo: params.payTo,
      network: params.network,
      decision: "BLOCK",
      grade: null,
      score: null,
      uptime7d: null,
      reasons: ["Seller payTo wallet was not found in the BIQ x402 Conformance Index"],
      costUsd: params.costUsd,
      settlement: params.settlement,
    };
  }

  const { grade, score, uptime7d = null } = params.record;
  if (score < 60 || grade === "D" || grade === "F") {
    reasons.push(`Conformance score ${score}/100 (grade ${grade}) is below minimum safety floor 60`);
    return {
      payTo: params.payTo,
      network: params.network,
      decision: "BLOCK",
      grade,
      score,
      uptime7d,
      reasons,
      costUsd: params.costUsd,
      settlement: params.settlement,
    };
  }

  if (score < minScore || (uptime7d !== null && uptime7d < minUptime)) {
    if (score < minScore) {
      reasons.push(`Score ${score}/100 (grade ${grade}) below target ${minScore}`);
    }
    if (uptime7d !== null && uptime7d < minUptime) {
      reasons.push(`7d valid-402 uptime ${(uptime7d * 100).toFixed(1)}% below ${(minUptime * 100).toFixed(0)}%`);
    }
    return {
      payTo: params.payTo,
      network: params.network,
      decision: "CAUTION",
      grade,
      score,
      uptime7d,
      reasons,
      costUsd: params.costUsd,
      settlement: params.settlement,
    };
  }

  reasons.push(
    `Grade ${grade} (${score}/100)${uptime7d !== null ? `, ${(uptime7d * 100).toFixed(1)}% 7d uptime` : ""}`
  );
  return {
    payTo: params.payTo,
    network: params.network,
    decision: "ALLOW",
    grade,
    score,
    uptime7d,
    reasons,
    costUsd: params.costUsd,
    settlement: params.settlement,
  };
}

/**
 * Verifies post-quantum FIPS 204 (ML-DSA-65) and FIPS 205 (SLH-DSA-SHA2-128f)
 * co-signatures over a 32-byte digest with BIQ's domain separation context.
 */
export function verifyPostQuantumSignatures(params: {
  digestHex: string;
  context: string;
  signatures: OraclePqSignature[];
  keys: OracleKeyMaterial["postQuantum"]["keys"];
}): { allValid: boolean; checks: Array<{ alg: string; keyId: string; valid: boolean }> } {
  if (!HEX32_RE.test(params.digestHex)) {
    throw new Error(`Invalid 32-byte hex digest: ${params.digestHex}`);
  }
  const msgBytes = new Uint8Array(Buffer.from(params.digestHex.slice(2), "hex"));
  const ctxBytes = new Uint8Array(Buffer.from(params.context, "utf8"));

  const checks: Array<{ alg: string; keyId: string; valid: boolean }> = [];
  for (const entry of params.signatures) {
    const keyMeta = params.keys.find((k) => k.keyId === entry.keyId && k.alg === entry.alg);
    if (!keyMeta) {
      checks.push({ alg: entry.alg, keyId: entry.keyId, valid: false });
      continue;
    }
    const pubBytes = new Uint8Array(Buffer.from(keyMeta.publicKey, "base64"));
    const sigBytes = new Uint8Array(Buffer.from(entry.signature, "base64"));

    let valid = false;
    try {
      if (entry.alg === "ML-DSA-65") {
        valid = ml_dsa65.verify(sigBytes, msgBytes, pubBytes, { context: ctxBytes });
      } else if (entry.alg === "SLH-DSA-SHA2-128f") {
        valid = slh_dsa_sha2_128f.verify(sigBytes, msgBytes, pubBytes, { context: ctxBytes });
      }
    } catch {
      valid = false;
    }
    checks.push({ alg: entry.alg, keyId: entry.keyId, valid });
  }

  return {
    allValid: checks.length > 0 && checks.every((c) => c.valid),
    checks,
  };
}

/**
 * Verifies a BIQ Signed Oracle price report across both EIP-712 ECDSA and
 * optional post-quantum ML-DSA-65 + SLH-DSA-SHA2-128f co-signatures.
 */
export async function verifyOracleReport(params: {
  report: OracleReportInput;
  signature: string;
  oracleKeys: OracleKeyMaterial;
  digest?: string;
  pqSignatures?: OraclePqSignature[];
  pqContext?: string;
  nowMs?: number;
}): Promise<OracleVerificationResult> {
  const { report, signature, oracleKeys } = params;
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("Malformed 65-byte ECDSA signature");
  }
  if (
    !HEX32_RE.test(report.feedId) ||
    !HEX32_RE.test(report.metaHash) ||
    !DECIMAL_RE.test(report.value) ||
    !DECIMAL_RE.test(report.observedAt) ||
    !DECIMAL_RE.test(report.expiresAt) ||
    !Number.isInteger(report.decimals)
  ) {
    throw new Error("Malformed BIQ Oracle report fields");
  }

  const typedMessage = {
    feedId: report.feedId as `0x${string}`,
    value: BigInt(report.value),
    decimals: report.decimals,
    observedAt: BigInt(report.observedAt),
    expiresAt: BigInt(report.expiresAt),
    metaHash: report.metaHash as `0x${string}`,
  };

  const verifierAddr = (oracleKeys.verifier || BIQ_ORACLE_CONFIG.verifier) as `0x${string}`;
  const expectedSigner = (oracleKeys.ecdsa?.signer || BIQ_ORACLE_CONFIG.ecdsaSigner).toLowerCase();

  const recovered = await recoverTypedDataAddress({
    domain: {
      name: "BIQ Oracle",
      version: "1",
      chainId: oracleKeys.chainId || BIQ_ORACLE_CONFIG.chainId,
      verifyingContract: verifierAddr,
    },
    types: REPORT_TYPES,
    primaryType: "Report",
    message: typedMessage,
    signature: signature as `0x${string}`,
  }).catch(() => null);

  const ecdsaSignerMatches = recovered !== null && recovered.toLowerCase() === expectedSigner;
  const nowMs = params.nowMs ?? Date.now();
  const expired = Number(typedMessage.expiresAt) * 1000 <= nowMs;

  let pqResult: { allValid: boolean; checks: Array<{ alg: string; keyId: string; valid: boolean }> } = {
    allValid: false,
    checks: [],
  };
  if (params.digest && params.pqSignatures && params.pqSignatures.length > 0) {
    pqResult = verifyPostQuantumSignatures({
      digestHex: params.digest,
      context: params.pqContext ?? oracleKeys.postQuantum.reportContext,
      signatures: params.pqSignatures,
      keys: oracleKeys.postQuantum.keys,
    });
  }

  return {
    mode: "price-report",
    verified: ecdsaSignerMatches && !expired && (pqResult.checks.length === 0 || pqResult.allValid),
    ecdsaSignerMatches,
    recoveredSigner: recovered,
    postQuantumVerified: pqResult.checks.length > 0 ? pqResult.allValid : false,
    postQuantumChecks: pqResult.checks,
    expired,
    observedAt: new Date(Number(typedMessage.observedAt) * 1000).toISOString(),
    expiresAt: new Date(Number(typedMessage.expiresAt) * 1000).toISOString(),
    costUsd: 0,
    settlement: null,
  };
}
