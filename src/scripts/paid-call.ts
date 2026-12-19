import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import { createBlockchainIqPlugin } from "../plugin.js";
import type { SettlementReceipt } from "../types.js";
import { loadLocalEnv, parseCliArgs } from "./env.js";

function explorerLink(rail: string, txHash: string | null): string | null {
  if (!txHash) return null;
  if (rail === "solana") return `https://solscan.io/tx/${txHash}`;
  if (rail === "base") return `https://basescan.org/tx/${txHash}`;
  if (rail === "polygon") return `https://polygonscan.com/tx/${txHash}`;
  return null;
}

async function main(): Promise<void> {
  loadLocalEnv();
  const args = parseCliArgs(process.argv.slice(2));

  const solanaKey = process.env.SOLANA_PRIVATE_KEY?.trim();
  const evmKey = process.env.AGENT_PRIVATE_KEY?.trim() || process.env.EVM_PRIVATE_KEY?.trim();
  if (!solanaKey && !evmKey) {
    console.error(
      "Missing wallet key. Set SOLANA_PRIVATE_KEY (USDC on Solana) or AGENT_PRIVATE_KEY (USDC on Base) in .env or environment."
    );
    process.exit(1);
  }

  const networkArg =
    typeof args.network === "string"
      ? (args.network.toLowerCase() as "auto" | "solana" | "base" | "polygon")
      : undefined;

  const guardAsset = typeof args.guard === "string" ? args.guard : null;
  const resourceId = typeof args.resource === "string" ? args.resource : "brief";
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

  // SolanaAgentKit requires a BaseWallet; if only EVM key is provided for Base testing,
  // generate an ephemeral non-paying Solana placeholder wallet so the plugin routes over Base.
  const dummySolWallet = new KeypairWallet(Keypair.generate(), rpcUrl);
  const plugin = createBlockchainIqPlugin({
    solanaSecretKey: solanaKey,
    evmPrivateKey: evmKey,
    network: networkArg,
    solanaRpcUrl: rpcUrl,
  });

  const agent = new SolanaAgentKit(dummySolWallet, rpcUrl, {}).use(plugin);
  const status = await plugin.methods.biqSpendStatus();
  console.log(
    `Configured rail=${status.rail ?? "none"} | solana=${status.solanaAddress ?? "unset"} | evm=${status.evmAddress ?? "unset"}`
  );
  console.log(
    `Owner safeguards: maxPerCall=$${status.ledger.maxUsdcPerCall.toFixed(2)}, remainingDaily=$${status.ledger.remainingDailyUsd.toFixed(2)}`
  );

  // Free preflight check before signing anything.
  const targetResource = guardAsset ? "brief" : resourceId;
  const preflight = await plugin.methods.biqPreflightQuote(targetResource);
  if (!preflight.safeguardChecks.readyToPay) {
    console.error("Preflight safeguard check refused payment:", preflight.safeguardChecks.reasons);
    process.exit(1);
  }
  console.log(
    `Preflight OK: ${targetResource} quoted $${preflight.offer?.amountUsd.toFixed(4) ?? "0.0000"} USDC on ${preflight.selectedRail}`
  );

  if (guardAsset) {
    const action = agent.actions.find((a) => a.name === "BIQ_SOLANA_TRADE_GUARD");
    if (!action) throw new Error("BIQ_SOLANA_TRADE_GUARD action missing");
    const result = await executeAction(action, agent, {
      asset: guardAsset,
      actionType: "swap",
    });
    console.log("\n=== BIQ_SOLANA_TRADE_GUARD RESULT ===");
    console.log(JSON.stringify(result, null, 2));
    const settlements = (result.settlements as SettlementReceipt[] | undefined) ?? [];
    for (const s of settlements) {
      console.log(`Tx Hash (${s.rail}): ${s.txHash}`);
      const link = explorerLink(s.rail, s.txHash);
      if (link) console.log(`Explorer: ${link}`);
    }
    return;
  }

  const action = agent.actions.find((a) => a.name === "BIQ_QUERY_RESOURCE");
  if (!action) throw new Error("BIQ_QUERY_RESOURCE action missing");
  const result = await executeAction(action, agent, { resourceId });
  if (result.status !== "success") {
    throw new Error(String(result.message ?? "Paid x402 call failed"));
  }

  const settlement = result.settlement as SettlementReceipt | null | undefined;
  console.log("\n=== LIVE PAID x402 CALL SUCCEEDED ===");
  console.log(`Resource: ${resourceId} | Cost: $${Number(result.costUsd ?? 0).toFixed(4)} USDC`);
  if (settlement) {
    console.log(`Rail:     ${settlement.rail} (${settlement.network})`);
    console.log(`Payer:    ${settlement.payer}`);
    console.log(`PayTo:    ${settlement.payTo}`);
    console.log(`Tx Hash:  ${settlement.txHash}`);
    const link = explorerLink(settlement.rail, settlement.txHash);
    if (link) console.log(`Explorer: ${link}`);
  }
  console.log("Payload:", JSON.stringify(result.payload, null, 2));
}

main().catch((err) => {
  console.error("Paid call error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
