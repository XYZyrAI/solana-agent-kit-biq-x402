import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import { createBlockchainIqPlugin } from "../plugin.js";
import { parseCliArgs } from "./env.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const query = typeof args.query === "string" ? args.query : undefined;
  const maxPriceUsd = typeof args["max-price"] === "string" ? Number.parseFloat(args["max-price"]) : undefined;
  const freeOnly = args.free === true;

  // Ephemeral throwaway keypair (read-only free action, zero wallet funds needed).
  const dummyWallet = new KeypairWallet(Keypair.generate(), "https://api.mainnet-beta.solana.com");
  const agent = new SolanaAgentKit(dummyWallet, "https://api.mainnet-beta.solana.com", {}).use(
    createBlockchainIqPlugin({ ledgerPath: null })
  );

  const action = agent.actions.find((a) => a.name === "BIQ_CATALOG");
  if (!action) throw new Error("BIQ_CATALOG action not registered");

  const res = await executeAction(action, agent, { query, maxPriceUsd, freeOnly });
  if (res.status !== "success") {
    throw new Error(String(res.message ?? "Failed to fetch catalog"));
  }

  console.log(`Blockchain IQ x402 Live Catalog (${res.count} matching resources):`);
  for (const r of res.resources as Array<{ id: string; price: string; path: string; title: string }>) {
    console.log(`- ${r.id.padEnd(28)} ${r.price.padEnd(8)} ${r.path} (${r.title})`);
  }
}

main().catch((err) => {
  console.error("Catalog error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
