import { z } from "zod";
import type { Action, SolanaAgentKit } from "solana-agent-kit";
import type { BlockchainIqX402Client } from "./client.js";

function toRecord<T extends object>(value: T): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

/**
 * Builds the 8 Solana Agent Kit v2 Actions backed by a shared owner-configured
 * `BlockchainIqX402Client` instance.
 */
export function createBlockchainIqActions(client: BlockchainIqX402Client): Action[] {
  const catalogAction: Action = {
    name: "BIQ_CATALOG",
    similes: [
      "list blockchain iq endpoints",
      "search biq x402 catalog",
      "check blockchain iq api prices",
      "discover x402 crypto data resources",
    ],
    description:
      "Lists and filters all 63+ Blockchain IQ x402 resources with current USD prices, free vs paid status, and required parameters (free, $0.00).",
    examples: [
      [
        {
          input: { query: "solana", maxPriceUsd: 0.1 },
          output: { count: 2, resources: [{ id: "network", price: "$0.03" }] },
          explanation: "Find affordable Solana-relevant endpoints in the live BIQ catalog.",
        },
      ],
    ],
    schema: z.object({
      query: z.string().optional().describe("Optional keyword filter across id, path, title, description"),
      maxPriceUsd: z.number().min(0).max(1000).optional().describe("Maximum USD price per call"),
      freeOnly: z.boolean().optional().describe("Return only free ($0.00) endpoints"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const resources = await client.listCatalog({
        query: input.query,
        maxPriceUsd: input.maxPriceUsd,
        freeOnly: input.freeOnly,
      });
      return {
        count: resources.length,
        resources: resources.map((r) => ({
          id: r.id,
          method: r.method,
          path: r.path,
          price: r.price,
          priceUsd: r.priceUsd,
          free: r.free,
          title: r.title,
          description: r.description,
        })),
      };
    },
  };

  const freeSampleAction: Action = {
    name: "BIQ_FREE_SAMPLE",
    similes: [
      "test blockchain iq free sample",
      "ask biq crypto question",
      "free bitcoin network sample",
    ],
    description:
      "Calls Blockchain IQ's free /api/x402/v1/sample endpoint (or free ask_biq endpoint when `question` is provided) with zero wallet spend.",
    examples: [
      [
        {
          input: { question: "SOL price" },
          output: { mode: "ask_biq", ok: true },
          explanation: "Query BIQ's free ask_biq API or test the free Bitcoin network sample.",
        },
      ],
    ],
    schema: z.object({
      question: z
        .string()
        .min(2)
        .max(200)
        .optional()
        .describe("Optional plain-language question for free /api/bot/v1/ask"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      if (input.question) {
        const answer = await client.askBiqFree(input.question);
        return { mode: "ask_biq", costUsd: 0, answer };
      }
      const sample = await client.getFreeSample();
      return { mode: "sample", costUsd: 0, ...toRecord(sample) };
    },
  };

  const preflightAction: Action = {
    name: "BIQ_PREFLIGHT_QUOTE",
    similes: [
      "quote blockchain iq price",
      "preflight x402 payment",
      "check 402 quote without paying",
    ],
    description:
      "Performs an unpaid HTTP 402 preflight request to any BIQ x402 resource, decodes PAYMENT-REQUIRED, and verifies payee, asset, per-call cap, and daily budget without spending USDC.",
    examples: [
      [
        {
          input: { resourceId: "brief" },
          output: { free: false, httpStatus: 402, safeguardChecks: { readyToPay: true } },
          explanation: "Verify the live $0.01 quote and safeguard checks for /brief before paying.",
        },
      ],
    ],
    schema: z.object({
      resourceId: z.string().min(1).max(64).describe("BIQ catalog id (e.g. 'brief', 'event-risk', 'network')"),
      pathParams: z.record(z.string()).optional().describe("Path parameters such as { chain: 'solana-network' }"),
      queryParams: z
        .record(z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Query parameters such as { days: 7 }"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const quote = await client.preflightResource(
        input.resourceId,
        input.pathParams,
        input.queryParams
      );
      return toRecord(quote);
    },
  };

  const queryResourceAction: Action = {
    name: "BIQ_QUERY_RESOURCE",
    similes: [
      "buy blockchain iq resource",
      "call blockchain iq x402 api",
      "fetch paid biq market data",
    ],
    description:
      "Buys any resource from the live Blockchain IQ x402 catalog (e.g. brief, event-risk, network, stablecoins, macro, research) in USDC on Solana or Base, guarded by owner spending caps and returning settlement tx proof.",
    examples: [
      [
        {
          input: { resourceId: "brief" },
          output: { resourceId: "brief", costUsd: 0.01, settlement: { txHash: "..." } },
          explanation: "Fetch the $0.01 BIQ Market Brief with full x402 settlement proof.",
        },
      ],
    ],
    schema: z.object({
      resourceId: z.string().min(1).max(64).describe("Catalog resource id (e.g. 'brief', 'network', 'research')"),
      pathParams: z.record(z.string()).optional().describe("Path params e.g. { coin: 'solana' } or { chain: 'solana-network' }"),
      queryParams: z
        .record(z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Query params e.g. { days: 7, minImportance: 2 }"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const result = await client.queryResource(
        input.resourceId,
        input.pathParams,
        input.queryParams
      );
      return toRecord(result);
    },
  };

  const tradeGuardAction: Action = {
    name: "BIQ_SOLANA_TRADE_GUARD",
    similes: [
      "check solana trade risk",
      "pre-swap risk gate",
      "evaluate solana entry using blockchain iq",
      "should i execute this solana swap",
    ],
    description:
      "Pre-trade & treasury risk gate for Solana swaps, leverage entries, and rebalances. Buys BIQ Market Brief ($0.01) plus optional Event Risk ($0.05), Solana Network Pulse ($0.03), and USDC Stablecoin Safety ($0.02) to emit a GO / CAUTION / HOLD verdict and position size multiplier.",
    examples: [
      [
        {
          input: { asset: "SOL", actionType: "swap" },
          output: { asset: "SOL", verdict: "GO", positionSizeMultiplier: 1.0, totalCostUsd: 0.01 },
          explanation: "Run a $0.01 pre-swap risk check on SOL before routing a Solana DEX trade.",
        },
      ],
    ],
    schema: z.object({
      asset: z.string().min(1).max(20).describe("Target asset symbol or id (e.g. SOL, BTC, ETH, XRP)"),
      actionType: z
        .enum(["swap", "leverage", "treasury_rebalance"])
        .optional()
        .describe("Planned Solana operation type (default: swap)"),
      includeEventRisk: z
        .boolean()
        .optional()
        .describe("Also fetch 7-day /event-risk ($0.05) if within owner cap"),
      includeSolanaPulse: z
        .boolean()
        .optional()
        .describe("Also fetch /network/solana-network ($0.03) if within owner cap"),
      includeStablecoinCheck: z
        .boolean()
        .optional()
        .describe("Also fetch /stablecoins ($0.02) to check USDC pause/gap status"),
      maxStalenessHours: z
        .number()
        .min(0.1)
        .max(72)
        .optional()
        .describe("Maximum snapshot age in hours before forcing HOLD (default 2)"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const result = await client.runTradeGuard({
        asset: input.asset,
        actionType: input.actionType,
        includeEventRisk: input.includeEventRisk,
        includeSolanaPulse: input.includeSolanaPulse,
        includeStablecoinCheck: input.includeStablecoinCheck,
        maxStalenessHours: input.maxStalenessHours,
      });
      return toRecord(result);
    },
  };

  const vendorGateAction: Action = {
    name: "BIQ_X402_VENDOR_GATE",
    similes: [
      "check x402 seller conformance",
      "grade x402 vendor before paying",
      "screen external x402 wallet",
    ],
    description:
      "Screens an external x402 seller wallet (payTo) against Blockchain IQ's Conformance Index (free index.json by default, or $0.05 30-day seller history when deepHistory=true) and returns ALLOW / CAUTION / BLOCK before paying.",
    examples: [
      [
        {
          input: { payTo: "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e" },
          output: { decision: "ALLOW", grade: "A", score: 100, costUsd: 0 },
          explanation: "Screen an x402 seller wallet's protocol conformance and 7-day uptime.",
        },
      ],
    ],
    schema: z.object({
      payTo: z.string().min(10).max(128).describe("Seller payout wallet (0x EVM or Solana base58)"),
      network: z.string().optional().describe("Optional CAIP-2 network (e.g. eip155:8453 or solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)"),
      deepHistory: z.boolean().optional().describe("Use paid 30-day /x402-seller-history ($0.05) instead of free index.json"),
      minScore: z.number().min(0).max(100).optional().describe("Minimum conformance score for ALLOW (default 75)"),
      minUptime7d: z.number().min(0).max(1).optional().describe("Minimum 7-day uptime ratio for ALLOW (default 0.85)"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const result = await client.checkVendorConformance({
        payTo: input.payTo,
        network: input.network,
        deepHistory: input.deepHistory,
        minScore: input.minScore,
        minUptime7d: input.minUptime7d,
      });
      return toRecord(result);
    },
  };

  const verifyOracleAction: Action = {
    name: "BIQ_VERIFY_ORACLE",
    similes: [
      "verify biq signed oracle",
      "verify post quantum oracle log",
      "check biq price attestation",
    ],
    description:
      "Verifies BIQ Signed Oracle attestations cryptographically: either a free daily log root via FIPS 204 ML-DSA-65 + FIPS 205 SLH-DSA-SHA2-128f post-quantum signatures (mode='daily-log', $0.00), or a paid token report via EIP-712 ECDSA + PQ co-signatures (mode='price-report', $0.03).",
    examples: [
      [
        {
          input: { mode: "daily-log", day: "2026-12-14" },
          output: { mode: "daily-log", verified: true, postQuantumVerified: true, costUsd: 0 },
          explanation: "Verify BIQ's daily oracle log root using post-quantum ML-DSA-65 and SLH-DSA signatures.",
        },
      ],
    ],
    schema: z.object({
      mode: z.enum(["daily-log", "price-report"]).describe("'daily-log' (free PQ verification) or 'price-report' ($0.03 EIP-712 + PQ)"),
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("UTC date YYYY-MM-DD for daily-log mode"),
      symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/).optional().describe("Token symbol on Base for price-report mode (e.g. cbBTC, WETH)"),
    }),
    handler: async (_agent: SolanaAgentKit, input) => {
      const result = await client.verifyOracle({
        mode: input.mode,
        day: input.day,
        symbol: input.symbol,
      });
      return toRecord(result);
    },
  };

  const spendLedgerAction: Action = {
    name: "BIQ_SPEND_LEDGER",
    similes: [
      "check biq usdc budget",
      "show x402 spend ledger",
      "view payment receipts",
    ],
    description:
      "Returns the configured payment rail, wallet address, owner per-call/daily USDC caps, today's atomic spend total, remaining budget, and reconciled PAYMENT-RESPONSE receipts (free, $0.00).",
    examples: [
      [
        {
          input: {},
          output: { rail: "solana", ledger: { spentUsdToday: 0.01, remainingDailyUsd: 0.49 } },
          explanation: "Inspect remaining USDC budget and settlement transaction receipts.",
        },
      ],
    ],
    schema: z.object({}),
    handler: async () => {
      const status = await client.getSpendStatus();
      return toRecord(status);
    },
  };

  return [
    catalogAction,
    freeSampleAction,
    preflightAction,
    queryResourceAction,
    tradeGuardAction,
    vendorGateAction,
    verifyOracleAction,
    spendLedgerAction,
  ];
}
