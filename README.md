# `solana-agent-kit-biq-x402`

A [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) v2 plugin for the [Blockchain IQ x402 API](https://www.blockchainiq.co/agents) (`x402 v2`, pay-per-call USDC on Solana and Base with zero API keys or accounts).

Built for the **Blockchain IQ Happy Holidays Build Contest (Solana Agent Kit slot)**.

## What it does

Instead of wrapping a single endpoint and dumping raw JSON, this plugin gives a Solana agent **eight structured actions** across Blockchain IQ's entire 63-resource catalog (`/api/x402/v1`), turning market briefs, event-risk calendars, network activity, stablecoin controls, conformance grades, and hybrid cryptographic price attestations into **actionable Solana pre-trade and counterparty decisions**:

| Action | Cost | What it does |
| --- | --- | --- |
| `BIQ_CATALOG` | Free (`$0.00`) | Live-discovers and filters all 63+ BIQ x402 endpoints and current USD prices. |
| `BIQ_FREE_SAMPLE` | Free (`$0.00`) | Verifies response parsing via `/sample` or queries free `/api/bot/v1/ask` (`ask_biq`). |
| `BIQ_PREFLIGHT_QUOTE` | Free (`$0.00`) | Probes HTTP `402`, decodes `PAYMENT-REQUIRED`, and verifies pinned payee/asset/caps before signing. |
| `BIQ_QUERY_RESOURCE` | `$0.01–$2.00` | Origin-pinned caller for any resource in `/api/x402/v1` within owner caps. |
| `BIQ_SOLANA_TRADE_GUARD` | `$0.01+` | Pre-swap / pre-leverage risk gate (`GO` / `CAUTION` / `HOLD` + `positionSizeMultiplier`: `1.0x` / `0.5x` / `0.0x`) detecting opposing 24h vs 30d trends, Tier-1 macro blackouts, stale snapshots, Solana activity shifts, and USDC pause events. |
| `BIQ_X402_VENDOR_GATE` | Free or `$0.05` | Screens third-party x402 `payTo` wallets via BIQ's Conformance Index (`index.json` free, or `/x402-seller-history` `$0.05`) and returns `ALLOW` / `CAUTION` / `BLOCK`. |
| `BIQ_VERIFY_ORACLE` | Free or `$0.03` | Verifies BIQ Signed Oracle daily log roots (`mode: "daily-log"`, free) using FIPS 204 `ML-DSA-65` + FIPS 205 `SLH-DSA-SHA2-128f` post-quantum signatures (`@noble/post-quantum`), or verifies paid `/oracle/price/{symbol}` reports via EIP-712 ECDSA + PQ co-signatures. |
| `BIQ_SPEND_LEDGER` | Free (`$0.00`) | Audits today's atomic micro-USDC spend, remaining daily budget, and reconciled `PAYMENT-RESPONSE` receipts. |

---

## Quick start (clean checkout)

Requires **Node.js 20+** (tested on Node 22/26). Install cleanly with install scripts disabled:

```bash
npm ci --ignore-scripts --no-audit
```

### 1. Run automated unit & safeguard tests ($0.00 spent, offline)

Runs local mock EVM (`@x402/evm`) and mock Solana (`@x402/svm` + local JSON-RPC) servers to verify payment signing, receipt decoding, all 5 spending safeguards, trade-guard rules, and EIP-712 + post-quantum signature verification:

```bash
npm test
```

### 2. Run the offline end-to-end demo ($0.00 spent, no keys needed)

```bash
npm run demo
```

### 3. Inspect the live BIQ catalog & unpaid 402 quote ($0.00 spent, no keys needed)

```bash
npm run catalog
npm run quote
```

### 4. Make one live paid call (~$0.01 USDC)

Provide **either** a Solana mainnet wallet holding USDC (`SOLANA_PRIVATE_KEY` — base58 string or JSON byte array; gasless for payer because BIQ's facilitator supplies `feePayer`) **or** a Base mainnet wallet holding USDC (`AGENT_PRIVATE_KEY` — `0x...` hex; gasless EIP-3009 settlement):

**Option A — Pay in USDC on Solana (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`):**

```bash
SOLANA_PRIVATE_KEY="your_base58_secret_key" npm run paid-call
```

**Option B — Pay in USDC on Base (`eip155:8453`):**

```bash
AGENT_PRIVATE_KEY="0x_your_evm_private_key" npm run paid-call
```

**Option C — Run `BIQ_SOLANA_TRADE_GUARD` live on `SOL` (`$0.01` USDC):**

```bash
SOLANA_PRIVATE_KEY="your_base58_secret_key" npm run paid-call -- --guard SOL
```

On Windows PowerShell, set the environment variable first or copy `.env.example` to `.env`:

```powershell
Copy-Item .env.example .env
# Edit .env with SOLANA_PRIVATE_KEY or AGENT_PRIVATE_KEY
npm run paid-call
```

The command prints the preflight verification, decoded `PAYMENT-RESPONSE` settlement receipt (`txHash`, `payer`, `payTo`, `network`), explorer URL, and response JSON.

---

## Five-layer spending safeguards (owner-enforced)

All limits are configured by the **host/owner** (via constructor options or env vars) and are never exposed in Zod tool parameters:

1. **Dedicated key isolation:** Secrets come strictly from `SOLANA_PRIVATE_KEY`, `AGENT_PRIVATE_KEY` / `EVM_PRIVATE_KEY`, or the host `KeypairWallet` — never committed or logged.
2. **Per-call USD cap (`BIQ_MAX_USDC_PER_CALL`, default `$0.05`, hard ceiling `$25.00`):** Enforced in `@x402/core` `spendControls.maxAmountPerPayment` (`spendControls: false` is never used) and pre-checked in `bigint` atomic units before signing.
3. **Exact CAIP-2 network & USDC asset pinning:** Registers only `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) or `eip155:8453` (USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) — never wildcard `solana:*` or `eip155:*`.
4. **Daily atomic USDC budget, pinned payee allowlist, no redirects, and anti-retry lock:**
   - `onBeforePaymentCreation` verifies the exact pinned Blockchain IQ `payTo` address (`HJF8qQWbgwHM3yzVSnsGDupTaZ2mfpjwwyzUfgqwvZUu` on Solana, `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e` on Base), rejects unexpected `extra.splits` multi-recipient payloads, enforces `BIQ_DAILY_BUDGET_USD` (default `$0.50`, persisted per UTC day in `.biq-spend-ledger.json`), and caps signing to **1 attempt per call**.
   - Transport enforces `redirect: "error"` and strict origin pinning to `https://www.blockchainiq.co/api/x402/v1`.
5. **Unpaid 402 preflight & receipt reconciliation:** Every settlement receipt from `PAYMENT-RESPONSE` is decoded and recorded in the spend ledger.

---

## Programmatic usage with Solana Agent Kit

```ts
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, createVercelAITools, executeAction } from "solana-agent-kit";
import { createBlockchainIqPlugin } from "solana-agent-kit-biq-x402";

const wallet = new KeypairWallet(Keypair.fromSecretKey(/* ... */), "https://api.mainnet-beta.solana.com");

const agent = new SolanaAgentKit(wallet, "https://api.mainnet-beta.solana.com", {}).use(
  createBlockchainIqPlugin({
    network: "auto", // uses Solana USDC when Solana key is present, or Base USDC
    maxUsdcPerCall: 0.05,
    dailyBudgetUsd: 0.50,
  })
);

// Option 1: Direct typed plugin methods
const guard = await agent.methods.biqRunTradeGuard({ asset: "SOL", actionType: "swap" });
console.log(guard.verdict, guard.positionSizeMultiplier, guard.settlements);

// Option 2: Solana Agent Kit Action executor
const action = agent.actions.find((a) => a.name === "BIQ_VERIFY_ORACLE")!;
const pqCheck = await executeAction(action, agent, { mode: "daily-log", day: "2026-12-14" });
console.log(pqCheck);

// Option 3: Export to Vercel AI SDK tools
const tools = createVercelAITools(agent, agent.actions);
```

---

## Security & disclaimer

- **Never commit `.env`, private keys, or `.biq-spend-ledger.json`**. `.gitignore` excludes them by default.
- Use a dedicated small-balance wallet when testing paid calls.
- Market data and analysis from Blockchain IQ is informational only and **not investment advice** (see [https://www.blockchainiq.co/terms](https://www.blockchainiq.co/terms)).

## License

[MIT](LICENSE)
