export const BIQ_ORIGIN = "https://www.blockchainiq.co";
export const BIQ_API_BASE = `${BIQ_ORIGIN}/api/x402/v1`;
export const BIQ_AGENT_INDEX_URL = `${BIQ_ORIGIN}/agent-index.json`;
export const BIQ_X402_INDEX_URL = `${BIQ_ORIGIN}/api/x402/index.json`;
export const BIQ_ASK_URL = `${BIQ_ORIGIN}/api/bot/v1/ask`;

export const DEFAULT_MAX_USDC_PER_CALL = 0.05;
export const HARD_CEILING_USDC_PER_CALL = 25.0;
export const DEFAULT_DAILY_BUDGET_USD = 0.5;
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_CATALOG_TTL_MS = 5 * 60_000;
export const DEFAULT_LEDGER_PATH = ".biq-spend-ledger.json";
export const USDC_DECIMALS = 6;

export type SupportedRailName = "solana" | "base" | "polygon";

export interface PinnedPaymentRail {
  readonly rail: SupportedRailName;
  readonly network: `solana:${string}` | `eip155:${string}`;
  readonly asset: string;
  readonly payTo: string;
  readonly symbol: "USDC";
  readonly decimals: number;
}

/**
 * Official Blockchain IQ x402 v2 payment rails pinned in client code so an agent
 * or compromised 402 response cannot redirect USDC payments to an arbitrary wallet.
 */
export const PINNED_PAYMENT_RAILS: Readonly<Record<SupportedRailName, PinnedPaymentRail>> = Object.freeze({
  solana: {
    rail: "solana",
    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    payTo: "HJF8qQWbgwHM3yzVSnsGDupTaZ2mfpjwwyzUfgqwvZUu",
    symbol: "USDC",
    decimals: USDC_DECIMALS,
  },
  base: {
    rail: "base",
    network: "eip155:8453",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e",
    symbol: "USDC",
    decimals: USDC_DECIMALS,
  },
  polygon: {
    rail: "polygon",
    network: "eip155:137",
    asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    payTo: "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e",
    symbol: "USDC",
    decimals: USDC_DECIMALS,
  },
});

export const BIQ_ORACLE_CONFIG = Object.freeze({
  scheme: "biq-oracle-hybrid-v1",
  chainId: 8453,
  verifier: "0x1ab62916a7978d7d700930bc9176533ce16bd330" as `0x${string}`,
  ecdsaSigner: "0x92AACe6225d11efCa7eCc47e247C588C8B4Ef681" as `0x${string}`,
  reportContext: "BIQ Oracle report v1",
  logContext: "BIQ Oracle daily log v1",
  keysUrl: `${BIQ_API_BASE}/oracle/keys`,
  logBaseUrl: `${BIQ_API_BASE}/oracle/log`,
});
