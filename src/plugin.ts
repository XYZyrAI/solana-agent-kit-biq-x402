import type { Plugin, SolanaAgentKit } from "solana-agent-kit";
import { createBlockchainIqActions } from "./actions.js";
import { BlockchainIqX402Client } from "./client.js";
import type { BlockchainIqPluginConfig } from "./types.js";

export interface BlockchainIqPluginMethods {
  biqClient: () => BlockchainIqX402Client;
  biqListCatalog: BlockchainIqX402Client["listCatalog"];
  biqFreeSample: BlockchainIqX402Client["getFreeSample"];
  biqAskFree: BlockchainIqX402Client["askBiqFree"];
  biqPreflightQuote: BlockchainIqX402Client["preflightResource"];
  biqQueryResource: BlockchainIqX402Client["queryResource"];
  biqRunTradeGuard: BlockchainIqX402Client["runTradeGuard"];
  biqCheckVendorConformance: BlockchainIqX402Client["checkVendorConformance"];
  biqVerifyOracle: BlockchainIqX402Client["verifyOracle"];
  biqSpendStatus: BlockchainIqX402Client["getSpendStatus"];
}

/**
 * Creates a Solana Agent Kit v2 Plugin for Blockchain IQ's x402 API.
 * Usage: `const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(createBlockchainIqPlugin())`
 */
export function createBlockchainIqPlugin(
  config: BlockchainIqPluginConfig = {}
): Plugin & { methods: BlockchainIqPluginMethods } {
  const client = new BlockchainIqX402Client(config);
  const actions = createBlockchainIqActions(client);

  const methods: BlockchainIqPluginMethods = {
    biqClient: () => client,
    biqListCatalog: (filters) => client.listCatalog(filters),
    biqFreeSample: () => client.getFreeSample(),
    biqAskFree: (question) => client.askBiqFree(question),
    biqPreflightQuote: (resourceId, pathParams, queryParams) =>
      client.preflightResource(resourceId, pathParams, queryParams),
    biqQueryResource: (resourceId, pathParams, queryParams) =>
      client.queryResource(resourceId, pathParams, queryParams),
    biqRunTradeGuard: (input) => client.runTradeGuard(input),
    biqCheckVendorConformance: (params) => client.checkVendorConformance(params),
    biqVerifyOracle: (params) => client.verifyOracle(params),
    biqSpendStatus: () => client.getSpendStatus(),
  };

  return {
    name: "blockchainiq-x402",
    methods,
    actions,
    initialize(agent: SolanaAgentKit) {
      client.attachAgent(agent);
    },
  };
}
