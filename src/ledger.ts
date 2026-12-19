import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { USDC_DECIMALS } from "./constants.js";
import type { LedgerStatus, SettlementReceipt } from "./types.js";

interface PersistedLedgerState {
  day: string;
  spentAtomicToday: string;
  callsToday: number;
  receipts: SettlementReceipt[];
}

const ATOMIC_SCALE = 10 ** USDC_DECIMALS;

export function usdToAtomic(usd: number): bigint {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`Invalid USD amount: ${usd}`);
  }
  return BigInt(Math.round(usd * ATOMIC_SCALE));
}

export function atomicToUsd(atomic: bigint | string): number {
  const val = typeof atomic === "string" ? BigInt(atomic) : atomic;
  return Number(val) / ATOMIC_SCALE;
}

export function utcDay(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Atomic micro-USDC daily budget & receipt ledger.
 * Reserves spend at signing time (`reserveBeforeSign`) so even refused or
 * indeterminate settlements fail closed against the owner's daily limit.
 */
export class SpendLedger {
  private readonly filePath: string | null;
  private readonly dailyBudgetUsd: number;
  private readonly dailyBudgetAtomic: bigint;
  private readonly maxUsdcPerCall: number;
  private readonly nowFn: () => number;
  private state: PersistedLedgerState;

  constructor(options: {
    ledgerPath: string | null;
    dailyBudgetUsd: number;
    maxUsdcPerCall: number;
    nowFn?: () => number;
  }) {
    this.filePath = options.ledgerPath ? resolve(options.ledgerPath) : null;
    this.dailyBudgetUsd = options.dailyBudgetUsd;
    this.dailyBudgetAtomic = usdToAtomic(options.dailyBudgetUsd);
    this.maxUsdcPerCall = options.maxUsdcPerCall;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.state = this.loadOrInit();
  }

  private rollDayIfNeeded(): void {
    const today = utcDay(this.nowFn());
    if (this.state.day !== today) {
      this.state = {
        day: today,
        spentAtomicToday: "0",
        callsToday: 0,
        receipts: this.state.receipts.slice(-50),
      };
      this.persist();
    }
  }

  private loadOrInit(): PersistedLedgerState {
    const today = utcDay(this.nowFn());
    if (!this.filePath) {
      return { day: today, spentAtomicToday: "0", callsToday: 0, receipts: [] };
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedLedgerState>;
      if (parsed && parsed.day === today && typeof parsed.spentAtomicToday === "string") {
        return {
          day: parsed.day,
          spentAtomicToday: parsed.spentAtomicToday,
          callsToday: Number.isInteger(parsed.callsToday) ? Number(parsed.callsToday) : 0,
          receipts: Array.isArray(parsed.receipts) ? parsed.receipts.slice(-100) : [],
        };
      }
      return {
        day: today,
        spentAtomicToday: "0",
        callsToday: 0,
        receipts: Array.isArray(parsed?.receipts) ? parsed.receipts.slice(-50) : [],
      };
    } catch {
      return { day: today, spentAtomicToday: "0", callsToday: 0, receipts: [] };
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
  }

  wouldExceedDailyBudget(amountAtomic: bigint): boolean {
    this.rollDayIfNeeded();
    return BigInt(this.state.spentAtomicToday) + amountAtomic > this.dailyBudgetAtomic;
  }

  remainingAtomicToday(): bigint {
    this.rollDayIfNeeded();
    const spent = BigInt(this.state.spentAtomicToday);
    return spent >= this.dailyBudgetAtomic ? 0n : this.dailyBudgetAtomic - spent;
  }

  /**
   * Checks daily budget and atomically reserves the quoted spend BEFORE signing.
   * Returns `{ ok: true }` or `{ ok: false, reason }`.
   */
  reserveBeforeSign(amountAtomic: bigint): { ok: true } | { ok: false; reason: string } {
    this.rollDayIfNeeded();
    const current = BigInt(this.state.spentAtomicToday);
    const next = current + amountAtomic;
    if (next > this.dailyBudgetAtomic) {
      return {
        ok: false,
        reason: `Daily budget $${this.dailyBudgetUsd.toFixed(2)} exceeded (spent $${atomicToUsd(current).toFixed(4)} + quote $${atomicToUsd(amountAtomic).toFixed(4)})`,
      };
    }
    this.state.spentAtomicToday = next.toString();
    this.state.callsToday += 1;
    this.persist();
    return { ok: true };
  }

  recordSettlement(receipt: SettlementReceipt): void {
    this.rollDayIfNeeded();
    this.state.receipts.push(receipt);
    if (this.state.receipts.length > 100) {
      this.state.receipts = this.state.receipts.slice(-100);
    }
    this.persist();
  }

  getStatus(): LedgerStatus {
    this.rollDayIfNeeded();
    const spentAtomic = BigInt(this.state.spentAtomicToday);
    const remainingAtomic = this.remainingAtomicToday();
    return {
      day: this.state.day,
      spentAtomicToday: spentAtomic.toString(),
      spentUsdToday: atomicToUsd(spentAtomic),
      dailyBudgetUsd: this.dailyBudgetUsd,
      remainingDailyUsd: atomicToUsd(remainingAtomic),
      maxUsdcPerCall: this.maxUsdcPerCall,
      callsToday: this.state.callsToday,
      recentReceipts: [...this.state.receipts],
    };
  }
}
