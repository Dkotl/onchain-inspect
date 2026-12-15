import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import { Commitment, Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { HELIUS_RPC_URL, WALLET_PRIVATE_KEY } from "../../config.js";
export const POLL_INTERVAL_MS = 1_000;
export const COMMITMENT: Commitment = "confirmed";

if (!HELIUS_RPC_URL || !WALLET_PRIVATE_KEY) {
  throw new Error("Не указан RPC URL или WALLET_PRIVATE_KEY");
}

export const wallet = Keypair.fromSecretKey(bs58.decode(WALLET_PRIVATE_KEY));

export const connection = new Connection(HELIUS_RPC_URL, {
  commitment: COMMITMENT,
});

export const pumpSdk = new OnlinePumpSdk(connection);
