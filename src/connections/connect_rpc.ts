import { Commitment, Connection } from "@solana/web3.js";
import { HELIUS_RPC_URL } from "../config/config.js";
export const COMMITMENT: Commitment = "confirmed";

if (!HELIUS_RPC_URL) {
  throw new Error("Не указан RPC URL ");
}

export const connection = new Connection(HELIUS_RPC_URL, {
  commitment: COMMITMENT,
});
