import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction } from "solana-agent-kit";
import { createBlockchainIqPlugin } from "../plugin.js";
import { parseCliArgs } from "./env.js";

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const resourceId = typeof args.resource === "string" ? args.resource : "brief";

  const dummyWallet = new KeypairWallet(Keypair.generate(), "https://api.mainnet-beta.solana.com");
  const agent = new SolanaAgentKit(dummyWallet, "https://api.mainnet-beta.solana.com", {}).use(
    createBlockchainIqPlugin({ ledgerPath: null })
  );

  const action = agent.actions.find((a) => a.name === "BIQ_PREFLIGHT_QUOTE");
  if (!action) throw new Error("BIQ_PREFLIGHT_QUOTE action not registered");

  const quote = await executeAction(action, agent, { resourceId });
  console.log(JSON.stringify(quote, null, 2));
}

main().catch((err) => {
  console.error("Preflight quote error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
