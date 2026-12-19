import type { SolanaAgentKit } from "solana-agent-kit";
import {
  evaluateTradeGuard,
  evaluateVendorGate,
  verifyOracleReport,
  verifyPostQuantumSignatures,
} from "./analytics.js";
import { CatalogClient } from "./catalog.js";
import {
  BIQ_ASK_URL,
  BIQ_X402_INDEX_URL,
  DEFAULT_DAILY_BUDGET_USD,
  DEFAULT_LEDGER_PATH,
  DEFAULT_MAX_USDC_PER_CALL,
  DEFAULT_TIMEOUT_MS,
  HARD_CEILING_USDC_PER_CALL,
} from "./constants.js";
import { SpendLedger } from "./ledger.js";
import { executeGuardedCall, preflightQuote, type SafeguardRuntime } from "./safeguards.js";
import { resolveWalletCredentials, type ResolvedWalletCredentials } from "./signer.js";
import type {
  BlockchainIqPluginConfig,
  BriefResponseData,
  CatalogResource,
  EventRiskResponseData,
  LedgerStatus,
  NetworkActivityResponseData,
  OracleKeyMaterial,
  OraclePqSignature,
  OracleReportInput,
  OracleVerificationResult,
  PaidCallResult,
  PreflightQuoteResult,
  SettlementReceipt,
  StablecoinSnapshot,
  TradeGuardInput,
  TradeGuardResult,
  VendorGateResult,
  X402SellerRecord,
} from "./types.js";

function parseBoundedNumber(raw: number | string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const val = typeof raw === "number" ? raw : Number.parseFloat(raw);
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`Invalid numeric safeguard limit: ${raw}`);
  }
  return Math.min(val, max);
}

/**
 * High-level client backing all Blockchain IQ Solana Agent Kit actions and methods.
 */
export class BlockchainIqX402Client {
  readonly config: BlockchainIqPluginConfig;
  readonly catalog: CatalogClient;
  readonly ledger: SpendLedger;
  readonly maxUsdcPerCall: number;
  readonly dailyBudgetUsd: number;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly timeoutMs: number;
  private credentialsPromise: Promise<ResolvedWalletCredentials> | null = null;
  private agentRef?: SolanaAgentKit;

  constructor(config: BlockchainIqPluginConfig = {}, agent?: SolanaAgentKit) {
    this.config = config;
    this.agentRef = agent;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.maxUsdcPerCall = parseBoundedNumber(
      config.maxUsdcPerCall ?? process.env.BIQ_MAX_USDC_PER_CALL,
      DEFAULT_MAX_USDC_PER_CALL,
      HARD_CEILING_USDC_PER_CALL
    );
    this.dailyBudgetUsd = parseBoundedNumber(
      config.dailyBudgetUsd ?? process.env.BIQ_DAILY_BUDGET_USD,
      DEFAULT_DAILY_BUDGET_USD,
      1000
    );

    const ledgerPath =
      config.ledgerPath !== undefined
        ? config.ledgerPath
        : (process.env.BIQ_LEDGER_PATH ?? DEFAULT_LEDGER_PATH);

    this.ledger = new SpendLedger({
      ledgerPath,
      dailyBudgetUsd: this.dailyBudgetUsd,
      maxUsdcPerCall: this.maxUsdcPerCall,
    });

    this.catalog = new CatalogClient({
      apiBaseUrl: config.apiBaseUrl,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
  }

  attachAgent(agent: SolanaAgentKit): void {
    this.agentRef = agent;
    this.credentialsPromise = null;
  }

  async getCredentials(): Promise<ResolvedWalletCredentials> {
    if (!this.credentialsPromise) {
      this.credentialsPromise = resolveWalletCredentials(this.config, this.agentRef);
    }
    return this.credentialsPromise;
  }

  private async getRuntime(): Promise<SafeguardRuntime> {
    const credentials = await this.getCredentials();
    return {
      catalog: this.catalog,
      ledger: this.ledger,
      credentials,
      maxUsdcPerCall: this.maxUsdcPerCall,
      solanaRpcUrl: this.config.solanaRpcUrl ?? process.env.SOLANA_RPC_URL,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      onSettlement: this.config.onSettlement,
    };
  }

  async listCatalog(filters?: {
    query?: string;
    maxPriceUsd?: number;
    freeOnly?: boolean;
  }): Promise<CatalogResource[]> {
    return this.catalog.listResources(filters);
  }

  async getFreeSample(): Promise<PaidCallResult<unknown>> {
    const runtime = await this.getRuntime();
    const { url, resource } = await this.catalog.buildResourceUrl("sample");
    return executeGuardedCall(runtime, resource.id, url, false);
  }

  async askBiqFree(question: string): Promise<unknown> {
    const url = new URL(BIQ_ASK_URL);
    url.searchParams.set("format", "json");
    url.searchParams.set("q", question.trim());
    const res = await this.fetchImpl(url.toString(), {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`BIQ ask endpoint failed with HTTP ${res.status}`);
    }
    return res.json();
  }

  async preflightResource(
    resourceId: string,
    pathParams?: Record<string, string>,
    queryParams?: Record<string, string | number | boolean>
  ): Promise<PreflightQuoteResult> {
    const runtime = await this.getRuntime();
    const { url } = await this.catalog.buildResourceUrl(resourceId, pathParams, queryParams);
    return preflightQuote(runtime, url);
  }

  async queryResource<T = unknown>(
    resourceId: string,
    pathParams?: Record<string, string>,
    queryParams?: Record<string, string | number | boolean>
  ): Promise<PaidCallResult<T>> {
    const runtime = await this.getRuntime();
    const { url, resource } = await this.catalog.buildResourceUrl(
      resourceId,
      pathParams,
      queryParams
    );
    return executeGuardedCall<T>(runtime, resource.id, url, !resource.free);
  }

  async runTradeGuard(input: TradeGuardInput): Promise<TradeGuardResult> {
    const settlements: SettlementReceipt[] = [];
    let totalCostUsd = 0;

    const briefCall = await this.queryResource<{ data: BriefResponseData }>("brief");
    totalCostUsd += briefCall.costUsd;
    if (briefCall.settlement) settlements.push(briefCall.settlement);

    let eventRiskData: EventRiskResponseData | null = null;
    if (input.includeEventRisk) {
      const evCall = await this.queryResource<{ data: EventRiskResponseData }>(
        "event-risk",
        undefined,
        { days: 7, minImportance: 2 }
      );
      totalCostUsd += evCall.costUsd;
      if (evCall.settlement) settlements.push(evCall.settlement);
      eventRiskData = evCall.payload.data;
    }

    let solanaNetworkData: NetworkActivityResponseData | null = null;
    if (input.includeSolanaPulse) {
      const netCall = await this.queryResource<{ data: NetworkActivityResponseData }>("network", {
        chain: "solana-network",
      });
      totalCostUsd += netCall.costUsd;
      if (netCall.settlement) settlements.push(netCall.settlement);
      solanaNetworkData = netCall.payload.data;
    }

    let stablecoinsData: StablecoinSnapshot[] | null = null;
    if (input.includeStablecoinCheck) {
      const stCall = await this.queryResource<{ data: StablecoinSnapshot[] }>("stablecoins");
      totalCostUsd += stCall.costUsd;
      if (stCall.settlement) settlements.push(stCall.settlement);
      stablecoinsData = stCall.payload.data;
    }

    return evaluateTradeGuard({
      input,
      brief: briefCall.payload.data,
      eventRisk: eventRiskData,
      solanaNetwork: solanaNetworkData,
      stablecoins: stablecoinsData,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      settlements,
    });
  }

  async checkVendorConformance(params: {
    payTo: string;
    network?: string;
    deepHistory?: boolean;
    minScore?: number;
    minUptime7d?: number;
  }): Promise<VendorGateResult> {
    const network = params.network ?? "eip155:8453";
    if (params.deepHistory) {
      const call = await this.queryResource<{
        data: {
          payTo: string;
          network: string;
          summary: { latest: { grade: string; score: number } };
          days: Array<{ uptime7d?: number }>;
        };
      }>("x402-seller-history", undefined, { payTo: params.payTo, network, days: 30 });
      const latest = call.payload.data.summary?.latest;
      const latestDay = call.payload.data.days?.[call.payload.data.days.length - 1];
      return evaluateVendorGate({
        payTo: params.payTo,
        network,
        record: latest
          ? {
              payTo: params.payTo,
              network,
              grade: latest.grade,
              score: latest.score,
              uptime7d: latestDay?.uptime7d,
            }
          : null,
        minScore: params.minScore,
        minUptime7d: params.minUptime7d,
        costUsd: call.costUsd,
        settlement: call.settlement,
      });
    }

    // Free live conformance index check ($0.00), or fallback if non-default apiBaseUrl is mocked
    const indexUrl = this.config.apiBaseUrl
      ? `${this.config.apiBaseUrl.replace(/\/api\/x402\/v1\/?$/, "")}/api/x402/index.json`
      : BIQ_X402_INDEX_URL;

    const res = await this.fetchImpl(indexUrl, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch BIQ x402 Conformance Index: HTTP ${res.status}`);
    }
    const indexBody = (await res.json()) as { sellers?: X402SellerRecord[] };
    const sellers = indexBody.sellers ?? [];
    const match =
      sellers.find(
        (s) =>
          s.payTo.toLowerCase() === params.payTo.toLowerCase() &&
          (!params.network || s.network === network)
      ) ?? null;

    return evaluateVendorGate({
      payTo: params.payTo,
      network: match?.network ?? network,
      record: match,
      minScore: params.minScore,
      minUptime7d: params.minUptime7d,
      costUsd: 0,
      settlement: null,
    });
  }

  async verifyOracle(params: {
    mode: "daily-log" | "price-report";
    day?: string;
    symbol?: string;
  }): Promise<OracleVerificationResult> {
    const keysRes = await this.queryResource<{ data: OracleKeyMaterial }>("oracle-keys");
    const oracleKeys = keysRes.payload.data;

    if (params.mode === "daily-log") {
      const targetDay = params.day ?? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const logRes = await this.queryResource<{
        data: {
          day: string;
          rootSignatures: {
            digest: string;
            context: string;
            signatures: OraclePqSignature[];
          };
        };
      }>("oracle-log", { day: targetDay });

      const rootSig = logRes.payload.data.rootSignatures;
      const pq = verifyPostQuantumSignatures({
        digestHex: rootSig.digest,
        context: rootSig.context || oracleKeys.postQuantum.logContext,
        signatures: rootSig.signatures,
        keys: oracleKeys.postQuantum.keys,
      });

      return {
        mode: "daily-log",
        verified: pq.allValid,
        ecdsaSignerMatches: null,
        recoveredSigner: null,
        postQuantumVerified: pq.allValid,
        postQuantumChecks: pq.checks,
        expired: null,
        observedAt: targetDay,
        expiresAt: null,
        costUsd: 0,
        settlement: null,
      };
    }

    const symbol = params.symbol ?? "cbBTC";
    const priceRes = await this.queryResource<{
      data: {
        report: OracleReportInput;
        signature: string;
        digest?: string;
        pq?: { digest?: string; context?: string; signatures?: OraclePqSignature[] } | null;
      };
    }>("oracle-price", { symbol });

    const verified = await verifyOracleReport({
      report: priceRes.payload.data.report,
      signature: priceRes.payload.data.signature,
      oracleKeys,
      digest: priceRes.payload.data.pq?.digest ?? priceRes.payload.data.digest,
      pqSignatures: priceRes.payload.data.pq?.signatures,
      pqContext: priceRes.payload.data.pq?.context,
    });

    return {
      ...verified,
      costUsd: priceRes.costUsd,
      settlement: priceRes.settlement,
    };
  }

  async getSpendStatus(): Promise<{
    rail: string | null;
    solanaAddress: string | null;
    evmAddress: string | null;
    ledger: LedgerStatus;
  }> {
    const creds = await this.getCredentials();
    return {
      rail: creds.preferredRail,
      solanaAddress: creds.solanaAddress,
      evmAddress: creds.evmAddress,
      ledger: this.ledger.getStatus(),
    };
  }
}
