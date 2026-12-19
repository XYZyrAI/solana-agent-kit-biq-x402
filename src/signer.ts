import bs58 from "bs58";
import { createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, type KeyPairSigner } from "@solana/kit";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { SolanaAgentKit } from "solana-agent-kit";
import type { SupportedRailName } from "./constants.js";
import type { BlockchainIqPluginConfig, NetworkSelection } from "./types.js";

export interface ResolvedWalletCredentials {
  preferredRail: SupportedRailName | null;
  solanaSigner: KeyPairSigner | null;
  solanaAddress: string | null;
  evmAccount: PrivateKeyAccount | null;
  evmAddress: string | null;
}

/**
 * Parses a Solana secret key from a base58 string, a JSON byte-array string
 * (like `solana-keygen` id.json contents), or a raw Uint8Array.
 */
export function decodeSolanaSecretKeyBytes(raw: string | Uint8Array): Uint8Array {
  if (raw instanceof Uint8Array) {
    if (raw.length !== 64 && raw.length !== 32) {
      throw new Error(`Invalid Solana secret key byte length: ${raw.length} (expected 32 or 64)`);
    }
    return raw;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Empty SOLANA_PRIVATE_KEY");
  }

  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON array format for SOLANA_PRIVATE_KEY");
    }
    if (!Array.isArray(parsed) || (parsed.length !== 64 && parsed.length !== 32)) {
      throw new Error("SOLANA_PRIVATE_KEY JSON array must contain 32 or 64 bytes");
    }
    return Uint8Array.from(parsed.map((n) => Number(n)));
  }

  const bytes = bs58.decode(trimmed);
  if (bytes.length !== 64 && bytes.length !== 32) {
    throw new Error(`Invalid decoded base58 Solana key length: ${bytes.length} bytes (expected 32 or 64)`);
  }
  return bytes;
}

export async function buildSolanaKitSigner(secret: string | Uint8Array): Promise<KeyPairSigner> {
  const bytes = decodeSolanaSecretKeyBytes(secret);
  return bytes.length === 64
    ? createKeyPairSignerFromBytes(bytes)
    : createKeyPairSignerFromPrivateKeyBytes(bytes);
}

export function normalizeEvmPrivateKey(raw: string): `0x${string}` {
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid EVM private key format (expected 32-byte hex string)");
  }
  return hex as `0x${string}`;
}

/**
 * Resolves owner-supplied wallet signers without ever logging or returning secrets.
 * Priority: explicit plugin config -> environment variables -> SolanaAgentKit KeypairWallet payer.
 */
export async function resolveWalletCredentials(
  config: BlockchainIqPluginConfig,
  agent?: SolanaAgentKit
): Promise<ResolvedWalletCredentials> {
  const solanaInput =
    config.solanaSecretKey ??
    process.env.SOLANA_PRIVATE_KEY?.trim() ??
    extractKeypairSecretFromAgent(agent);

  const evmInput =
    config.evmPrivateKey ??
    process.env.AGENT_PRIVATE_KEY?.trim() ??
    process.env.EVM_PRIVATE_KEY?.trim();

  const solanaSigner = solanaInput ? await buildSolanaKitSigner(solanaInput) : null;
  const evmAccount = evmInput ? privateKeyToAccount(normalizeEvmPrivateKey(evmInput)) : null;

  const selection: NetworkSelection =
    config.network ??
    ((process.env.BIQ_NETWORK?.trim().toLowerCase() as NetworkSelection | undefined) || "auto");

  const preferredRail = pickRail(selection, Boolean(solanaSigner), Boolean(evmAccount));

  return {
    preferredRail,
    solanaSigner,
    solanaAddress: solanaSigner ? solanaSigner.address : null,
    evmAccount,
    evmAddress: evmAccount ? evmAccount.address : null,
  };
}

function extractKeypairSecretFromAgent(agent?: SolanaAgentKit): Uint8Array | undefined {
  if (!agent?.wallet) return undefined;
  const maybePayer = (agent.wallet as unknown as { payer?: { secretKey?: Uint8Array } }).payer;
  if (maybePayer?.secretKey instanceof Uint8Array) {
    return maybePayer.secretKey;
  }
  return undefined;
}

function pickRail(
  selection: NetworkSelection,
  hasSolana: boolean,
  hasEvm: boolean
): SupportedRailName | null {
  if (selection === "solana") {
    if (!hasSolana) {
      throw new Error(
        "BIQ_NETWORK=solana requires SOLANA_PRIVATE_KEY or a SolanaAgentKit KeypairWallet"
      );
    }
    return "solana";
  }
  if (selection === "base" || selection === "polygon") {
    if (!hasEvm) {
      throw new Error(
        `BIQ_NETWORK=${selection} requires AGENT_PRIVATE_KEY (or EVM_PRIVATE_KEY)`
      );
    }
    return selection;
  }
  // Auto mode: prefer Solana in a Solana Agent Kit plugin if available; otherwise Base EVM.
  if (hasSolana) return "solana";
  if (hasEvm) return "base";
  return null;
}
