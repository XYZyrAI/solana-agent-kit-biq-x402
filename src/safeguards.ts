import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import type { CatalogClient } from "./catalog.js";
import { PINNED_PAYMENT_RAILS, type PinnedPaymentRail, type SupportedRailName } from "./constants.js";
import { atomicToUsd, type SpendLedger, usdToAtomic, utcDay } from "./ledger.js";
import type { ResolvedWalletCredentials } from "./signer.js";
import type { PaidCallResult, PreflightQuoteResult, SettlementReceipt } from "./types.js";

export interface SafeguardRuntime {
  catalog: CatalogClient;
  ledger: SpendLedger;
  credentials: ResolvedWalletCredentials;
  maxUsdcPerCall: number;
  solanaRpcUrl?: string;
  fetchImpl: typeof globalThis.fetch;
  timeoutMs: number;
  onSettlement?: (receipt: SettlementReceipt) => void | Promise<void>;
}

function addressMatches(rail: SupportedRailName, a: string, b: string): boolean {
  if (rail === "solana") return a === b;
  return a.toLowerCase() === b.toLowerCase();
}

function findPinnedRailForRequirement(req: PaymentRequirements): PinnedPaymentRail | null {
  for (const rail of Object.values(PINNED_PAYMENT_RAILS)) {
    if (req.network === rail.network) return rail;
  }
  return null;
}

function hasUnexpectedSplits(req: PaymentRequirements): boolean {
  const splits = (req.extra as Record<string, unknown> | undefined)?.splits;
  return Array.isArray(splits) && splits.length > 0;
}

function validateRequirementAgainstPinnedRail(
  req: PaymentRequirements,
  expectedRail: PinnedPaymentRail,
  maxAtomicPerCall: bigint
): { ok: true } | { ok: false; reason: string } {
  if (req.scheme !== "exact") {
    return { ok: false, reason: `Unsupported payment scheme "${req.scheme}"` };
  }
  if (req.network !== expectedRail.network) {
    return { ok: false, reason: `Network mismatch: expected ${expectedRail.network}, got ${req.network}` };
  }
  if (!addressMatches(expectedRail.rail, req.asset, expectedRail.asset)) {
    return { ok: false, reason: `Unapproved asset ${req.asset} on ${req.network}` };
  }
  if (!addressMatches(expectedRail.rail, req.payTo, expectedRail.payTo)) {
    return { ok: false, reason: `Unapproved payTo wallet ${req.payTo} (expected ${expectedRail.payTo})` };
  }
  if (hasUnexpectedSplits(req)) {
    return { ok: false, reason: "Refusing payment requirement with unapproved extra.splits recipients" };
  }
  const amountAtomic = BigInt(req.amount);
  if (amountAtomic <= 0n) {
    return { ok: false, reason: `Invalid non-positive payment amount: ${req.amount}` };
  }
  if (amountAtomic > maxAtomicPerCall) {
    return {
      ok: false,
      reason: `Price $${atomicToUsd(amountAtomic).toFixed(4)} exceeds owner per-call cap $${atomicToUsd(maxAtomicPerCall).toFixed(2)}`,
    };
  }
  return { ok: true };
}

/**
 * Wraps fetch to enforce BIQ Spending Safeguards at transport level:
 * 1) strictly pinned origin/prefix, 2) refuse HTTP redirects, 3) bounded timeout.
 */
function createOriginPinnedFetch(
  catalog: CatalogClient,
  baseFetch: typeof globalThis.fetch,
  timeoutMs: number
): typeof globalThis.fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    catalog.assertOriginPinned(rawUrl);

    try {
      if (input instanceof Request) {
        const cloned = new Request(input, {
          redirect: "error",
          signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
        });
        return await baseFetch(cloned);
      }
      return await baseFetch(input, {
        ...init,
        redirect: "error",
        signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const causeMsg =
        err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
      if (/redirect/i.test(causeMsg) || (err instanceof Error && /redirect/i.test(err.message))) {
        throw new Error(`Refused HTTP redirect on BIQ request to ${rawUrl}`, { cause: err });
      }
      throw err;
    }
  };
}

/**
 * Performs an unpaid preflight check (zero spend) and validates the 402
 * quote against all 5 BIQ Spending Safeguards.
 */
export async function preflightQuote(
  runtime: SafeguardRuntime,
  url: string
): Promise<PreflightQuoteResult> {
  runtime.catalog.assertOriginPinned(url);
  const safeFetch = createOriginPinnedFetch(runtime.catalog, runtime.fetchImpl, runtime.timeoutMs);
  const res = await safeFetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  if (res.status === 200) {
    return {
      url,
      free: true,
      httpStatus: 200,
      selectedRail: null,
      offer: null,
      allOffers: [],
      safeguardChecks: {
        originPinned: true,
        payeePinned: true,
        assetPinned: true,
        noUnexpectedSplits: true,
        withinPerCallCap: true,
        withinDailyBudget: true,
        readyToPay: true,
        reasons: ["Resource is free (HTTP 200)"],
      },
    };
  }

  if (res.status !== 402) {
    throw new Error(`Unexpected preflight status HTTP ${res.status} for ${url}`);
  }

  const header = res.headers.get("PAYMENT-REQUIRED") ?? res.headers.get("payment-required");
  if (!header) {
    throw new Error(`HTTP 402 missing PAYMENT-REQUIRED header for ${url}`);
  }

  const decoded = decodePaymentRequiredHeader(header);
  const accepts = Array.isArray(decoded.accepts) ? decoded.accepts : [];
  const allOffers = accepts.map((req) => ({
    scheme: req.scheme,
    network: req.network,
    asset: req.asset,
    payTo: req.payTo,
    amountAtomic: req.amount,
    amountUsd: atomicToUsd(req.amount),
  }));

  const targetRail: PinnedPaymentRail =
    (runtime.credentials.preferredRail
      ? PINNED_PAYMENT_RAILS[runtime.credentials.preferredRail]
      : PINNED_PAYMENT_RAILS.solana);

  const matchingOffer =
    accepts.find((req) => req.network === targetRail.network) ?? accepts[0] ?? null;

  if (!matchingOffer) {
    return {
      url,
      free: false,
      httpStatus: 402,
      selectedRail: targetRail.rail,
      offer: null,
      allOffers,
      safeguardChecks: {
        originPinned: true,
        payeePinned: false,
        assetPinned: false,
        noUnexpectedSplits: true,
        withinPerCallCap: false,
        withinDailyBudget: false,
        readyToPay: false,
        reasons: ["No payment offers found in PAYMENT-REQUIRED header"],
      },
    };
  }

  const pinnedForOffer = findPinnedRailForRequirement(matchingOffer) ?? targetRail;
  const maxAtomic = usdToAtomic(runtime.maxUsdcPerCall);
  const reasons: string[] = [];

  const payeePinned = addressMatches(pinnedForOffer.rail, matchingOffer.payTo, pinnedForOffer.payTo);
  if (!payeePinned) {
    reasons.push(`Unapproved payTo ${matchingOffer.payTo} (expected ${pinnedForOffer.payTo})`);
  }

  const assetPinned =
    matchingOffer.network === pinnedForOffer.network &&
    addressMatches(pinnedForOffer.rail, matchingOffer.asset, pinnedForOffer.asset);
  if (!assetPinned) {
    reasons.push(`Unapproved asset/network ${matchingOffer.asset} on ${matchingOffer.network}`);
  }

  const noUnexpectedSplits = !hasUnexpectedSplits(matchingOffer);
  if (!noUnexpectedSplits) {
    reasons.push("Offer includes unexpected extra.splits recipients");
  }

  const amountAtomic = BigInt(matchingOffer.amount);
  const withinPerCallCap = amountAtomic > 0n && amountAtomic <= maxAtomic;
  if (!withinPerCallCap) {
    reasons.push(
      `Quoted $${atomicToUsd(amountAtomic).toFixed(4)} exceeds per-call cap $${runtime.maxUsdcPerCall.toFixed(2)}`
    );
  }

  const withinDailyBudget = !runtime.ledger.wouldExceedDailyBudget(amountAtomic);
  if (!withinDailyBudget) {
    reasons.push(
      `Quoted $${atomicToUsd(amountAtomic).toFixed(4)} would exceed daily budget $${runtime.ledger.getStatus().dailyBudgetUsd.toFixed(2)}`
    );
  }

  const readyToPay =
    payeePinned && assetPinned && noUnexpectedSplits && withinPerCallCap && withinDailyBudget;
  if (readyToPay) {
    reasons.push(
      `Quote verified: $${atomicToUsd(amountAtomic).toFixed(4)} USDC on ${pinnedForOffer.rail} to pinned BIQ payee`
    );
  }

  return {
    url,
    free: false,
    httpStatus: 402,
    selectedRail: pinnedForOffer.rail,
    offer: {
      scheme: matchingOffer.scheme,
      network: matchingOffer.network,
      asset: matchingOffer.asset,
      payTo: matchingOffer.payTo,
      amountAtomic: matchingOffer.amount,
      amountUsd: atomicToUsd(matchingOffer.amount),
      maxTimeoutSeconds: matchingOffer.maxTimeoutSeconds,
    },
    allOffers,
    safeguardChecks: {
      originPinned: true,
      payeePinned,
      assetPinned,
      noUnexpectedSplits,
      withinPerCallCap,
      withinDailyBudget,
      readyToPay,
      reasons,
    },
  };
}

/**
 * Executes a single guarded BIQ x402 call (free or paid) enforcing all 5 BIQ
 * Spending Safeguards, strict single-attempt signing, and receipt reconciliation.
 */
export async function executeGuardedCall<T = unknown>(
  runtime: SafeguardRuntime,
  resourceId: string,
  url: string,
  allowPaid: boolean
): Promise<PaidCallResult<T>> {
  runtime.catalog.assertOriginPinned(url);
  const safeFetch = createOriginPinnedFetch(runtime.catalog, runtime.fetchImpl, runtime.timeoutMs);

  if (!allowPaid) {
    const res = await safeFetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`BIQ request to ${resourceId} failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as T;
    return {
      url,
      resourceId,
      httpStatus: res.status,
      free: true,
      costUsd: 0,
      payload,
      settlement: null,
    };
  }

  const railName = runtime.credentials.preferredRail;
  if (!railName) {
    throw new Error(
      "No payment wallet configured. Set SOLANA_PRIVATE_KEY (USDC on Solana) or AGENT_PRIVATE_KEY (USDC on Base)."
    );
  }
  const pinnedRail = PINNED_PAYMENT_RAILS[railName];
  const maxAtomicPerCall = usdToAtomic(runtime.maxUsdcPerCall);

  const client = buildScopedX402Client(runtime, pinnedRail);
  const attemptState: { signAttempts: number; requirement?: PaymentRequirements } = {
    signAttempts: 0,
  };

  client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
    if (attemptState.signAttempts >= 1) {
      return {
        abort: true,
        reason: "Refusing automatic retry: max 1 payment signature allowed per call",
      };
    }

    const check = validateRequirementAgainstPinnedRail(
      selectedRequirements,
      pinnedRail,
      maxAtomicPerCall
    );
    if (!check.ok) {
      return { abort: true, reason: check.reason };
    }

    const budgetCheck = runtime.ledger.reserveBeforeSign(BigInt(selectedRequirements.amount));
    if (!budgetCheck.ok) {
      return { abort: true, reason: budgetCheck.reason };
    }

    attemptState.signAttempts += 1;
    attemptState.requirement = selectedRequirements;
    return undefined;
  });

  const payFetch = wrapFetchWithPayment(safeFetch, client);
  const res = await payFetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `BIQ x402 call to "${resourceId}" failed with HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 300)}` : ""}`
    );
  }

  const payload = (await res.json()) as T;
  const settlementHeader =
    res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("payment-response");

  let receipt: SettlementReceipt | null = null;
  let costUsd = 0;

  if (settlementHeader) {
    const settled = decodePaymentResponseHeader(settlementHeader);
    const amountAtomic = settled.amount ?? attemptState.requirement?.amount ?? "0";
    costUsd = atomicToUsd(amountAtomic);
    receipt = {
      timestamp: new Date().toISOString(),
      day: utcDay(),
      endpoint: new URL(url).pathname,
      resourceId,
      network: settled.network || pinnedRail.network,
      rail: railName,
      payer: settled.payer ?? null,
      payTo: pinnedRail.payTo,
      amountAtomic,
      amountUsd: costUsd,
      txHash: settled.transaction || null,
      success: settled.success,
    };
    runtime.ledger.recordSettlement(receipt);
    if (runtime.onSettlement) {
      await runtime.onSettlement(receipt);
    }
  } else if (attemptState.requirement) {
    // Endpoint returned 200 after a signed retry without PAYMENT-RESPONSE header
    const amountAtomic = attemptState.requirement.amount;
    costUsd = atomicToUsd(amountAtomic);
  }

  return {
    url,
    resourceId,
    httpStatus: res.status,
    free: receipt === null && attemptState.signAttempts === 0,
    costUsd,
    payload,
    settlement: receipt,
  };
}

function buildScopedX402Client(
  runtime: SafeguardRuntime,
  pinnedRail: PinnedPaymentRail
): x402Client {
  const client = new x402Client();
  // Scope strictly to the exact CAIP-2 network (never wildcards like eip155:* or solana:*).
  if (pinnedRail.rail === "solana") {
    if (!runtime.credentials.solanaSigner) {
      throw new Error("Solana rail selected without Solana signer");
    }
    const svmScheme = new ExactSvmScheme(
      runtime.credentials.solanaSigner,
      runtime.solanaRpcUrl ? { rpcUrl: runtime.solanaRpcUrl } : undefined
    );
    client.register(pinnedRail.network, svmScheme);
  } else {
    if (!runtime.credentials.evmAccount) {
      throw new Error("EVM rail selected without EVM signer");
    }
    client.register(pinnedRail.network, new ExactEvmScheme(runtime.credentials.evmAccount));
  }

  client.setSpendControls({
    maxAmountPerPayment: runtime.maxUsdcPerCall,
  });

  client.registerPolicy((_version, reqs) =>
    reqs.filter(
      (req) =>
        req.network === pinnedRail.network &&
        addressMatches(pinnedRail.rail, req.asset, pinnedRail.asset) &&
        addressMatches(pinnedRail.rail, req.payTo, pinnedRail.payTo) &&
        !hasUnexpectedSplits(req)
    )
  );

  return client;
}
