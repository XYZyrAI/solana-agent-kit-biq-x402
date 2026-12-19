import type { SupportedRailName } from "./constants.js";

export type NetworkSelection = "auto" | SupportedRailName;

/**
 * Owner-controlled plugin configuration. None of these fields are exposed to
 * LLM tool inputs so prompt injection cannot raise limits or redirect payees.
 */
export interface BlockchainIqPluginConfig {
  /** Base58 string, JSON byte-array string, or raw 32/64-byte Solana secret key. */
  solanaSecretKey?: string | Uint8Array;
  /** Optional Solana RPC URL used by @x402/svm to resolve USDC mint/ATA metadata. */
  solanaRpcUrl?: string;
  /** Hex-encoded EVM private key (`0x...`) for Base or Polygon USDC settlement. */
  evmPrivateKey?: `0x${string}` | string;
  /** Network selection (`auto` prefers Solana when both keys exist). */
  network?: NetworkSelection;
  /** Maximum USDC allowed per individual x402 call (default $0.05, hard ceiling $25.00). */
  maxUsdcPerCall?: number;
  /** Maximum cumulative USDC allowed per UTC day (default $0.50). */
  dailyBudgetUsd?: number;
  /** Disk path for spend ledger persistence, or `null` for in-memory only. */
  ledgerPath?: string | null;
  /** Optional base URL override for local mock testing (defaults to `https://www.blockchainiq.co/api/x402/v1`). */
  apiBaseUrl?: string;
  /** Optional custom fetch implementation (useful for unit tests and telemetry). */
  fetchImpl?: typeof globalThis.fetch;
  /** HTTP request timeout in milliseconds (default 20000). */
  timeoutMs?: number;
  /** Optional callback invoked whenever a paid settlement receipt is received. */
  onSettlement?: (receipt: SettlementReceipt) => void | Promise<void>;
}

export interface SettlementReceipt {
  timestamp: string;
  day: string;
  endpoint: string;
  resourceId: string;
  network: string;
  rail: SupportedRailName;
  payer: string | null;
  payTo: string;
  amountAtomic: string;
  amountUsd: number;
  txHash: string | null;
  success: boolean;
}

export interface LedgerStatus {
  day: string;
  spentAtomicToday: string;
  spentUsdToday: number;
  dailyBudgetUsd: number;
  remainingDailyUsd: number;
  maxUsdcPerCall: number;
  callsToday: number;
  recentReceipts: SettlementReceipt[];
}

export interface CatalogParameterSchema {
  type?: string;
  properties?: Record<
    string,
    {
      type?: string;
      enum?: unknown[];
      minimum?: number;
      maximum?: number;
      default?: unknown;
      pattern?: string;
      description?: string;
    }
  >;
  required?: string[];
}

export interface CatalogResource {
  id: string;
  method: string;
  path: string;
  priceClass: string;
  price: string;
  priceUsd: number;
  free: boolean;
  title: string;
  description: string;
  returns?: string;
  discovery?: {
    input?: Record<string, unknown>;
    inputSchema?: CatalogParameterSchema;
    pathParams?: Record<string, unknown>;
    pathParamsSchema?: CatalogParameterSchema;
    output?: unknown;
  };
}

export interface CatalogPayload {
  source: string;
  x402Version: number;
  network: string;
  networkName: string;
  asset: string;
  priceClasses: Record<string, string>;
  data: CatalogResource[];
}

export interface PreflightQuoteResult {
  url: string;
  free: boolean;
  httpStatus: number;
  selectedRail: SupportedRailName | null;
  offer: {
    scheme: string;
    network: string;
    asset: string;
    payTo: string;
    amountAtomic: string;
    amountUsd: number;
    maxTimeoutSeconds?: number;
  } | null;
  allOffers: Array<{
    scheme: string;
    network: string;
    asset: string;
    payTo: string;
    amountAtomic: string;
    amountUsd: number;
  }>;
  safeguardChecks: {
    originPinned: boolean;
    payeePinned: boolean;
    assetPinned: boolean;
    noUnexpectedSplits: boolean;
    withinPerCallCap: boolean;
    withinDailyBudget: boolean;
    readyToPay: boolean;
    reasons: string[];
  };
}

export interface PaidCallResult<T = unknown> {
  url: string;
  resourceId: string;
  httpStatus: number;
  free: boolean;
  costUsd: number;
  payload: T;
  settlement: SettlementReceipt | null;
}

export interface BriefCoinSnapshot {
  coinId: string;
  symbol: string;
  price: number | null;
  change24h: number | null;
  change7d: number | null;
  change30d: number | null;
  marketCapRank: number | null;
  priceSource: string;
}

export interface BriefEventItem {
  date: string;
  time: string | null;
  title: string;
  category: string;
  importance: number;
}

export interface BriefResponseData {
  asOf: string;
  coins: BriefCoinSnapshot[];
  events: BriefEventItem[];
  flags: string[];
}

export interface EventRiskItem {
  id: string;
  date: string;
  time: string | null;
  category: string;
  region?: string;
  title: string;
  importance: number;
  firm?: boolean;
  source?: string;
  sourceUrl?: string;
}

export interface EventRiskResponseData {
  from: string;
  days: number;
  events: EventRiskItem[];
  highImportance: number;
}

export interface NetworkMetric {
  panelSlug: string;
  title: string;
  unit: string;
  latest: { t: string; v: number };
  prior: { t: string; v: number };
  change7dPct: number;
}

export interface NetworkActivityResponseData {
  dashboardSlug: string;
  title: string;
  chain: string;
  metrics: NetworkMetric[];
  rankings: Array<{ panelSlug: string; title: string; top: Array<{ label: string; value: number }> }>;
  analystReads: Record<string, string>;
  refreshedAt: string;
}

export interface StablecoinSnapshot {
  chain: string;
  token: string;
  contract: string;
  asOfDay: string;
  totalSupply: number;
  supplyChange: { d1: number; d7: number; d30: number };
  paused: boolean;
  blacklist?: { current: number; complete: boolean; adds30d: number; removes30d: number };
  openGaps?: number;
  refreshedAt: string;
}

export interface TradeGuardInput {
  asset: string;
  actionType?: "swap" | "leverage" | "treasury_rebalance";
  includeEventRisk?: boolean;
  includeSolanaPulse?: boolean;
  includeStablecoinCheck?: boolean;
  maxStalenessHours?: number;
}

export interface TradeGuardResult {
  asset: string;
  actionType: "swap" | "leverage" | "treasury_rebalance";
  verdict: "GO" | "CAUTION" | "HOLD";
  positionSizeMultiplier: 1.0 | 0.5 | 0.0;
  asOf: string;
  stale: boolean;
  assetSnapshot: BriefCoinSnapshot | null;
  reasons: string[];
  eventWarnings: string[];
  solanaPulseSummary: string | null;
  stablecoinSafetySummary: string | null;
  totalCostUsd: number;
  settlements: SettlementReceipt[];
}

export interface X402SellerRecord {
  rank?: number;
  payTo: string;
  network: string;
  asset?: string;
  grade: string;
  score: number;
  resources?: number;
  uptime7d?: number;
  l30Calls?: number;
  l30Payers?: number;
  hostnames?: string[];
  serviceNames?: string[];
}

export interface VendorGateResult {
  payTo: string;
  network: string;
  decision: "ALLOW" | "CAUTION" | "BLOCK";
  grade: string | null;
  score: number | null;
  uptime7d: number | null;
  reasons: string[];
  costUsd: number;
  settlement: SettlementReceipt | null;
}

export interface OracleKeyMaterial {
  scheme: string;
  network: string;
  chainId: number;
  verifier: string;
  ecdsa: { alg: string; signer: string };
  postQuantum: {
    scheme: string;
    keys: Array<{ alg: string; keyId: string; publicKey: string }>;
    reportContext: string;
    logContext: string;
  };
}

export interface OracleReportInput {
  feedId: string;
  value: string;
  decimals: number;
  observedAt: string;
  expiresAt: string;
  metaHash: string;
}

export interface OraclePqSignature {
  alg: string;
  keyId: string;
  signature: string;
}

export interface OracleVerificationResult {
  mode: "price-report" | "daily-log";
  verified: boolean;
  ecdsaSignerMatches: boolean | null;
  recoveredSigner: string | null;
  postQuantumVerified: boolean;
  postQuantumChecks: Array<{ alg: string; keyId: string; valid: boolean }>;
  expired: boolean | null;
  observedAt: string | null;
  expiresAt: string | null;
  costUsd: number;
  settlement: SettlementReceipt | null;
}
