import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { WALLET_PRIVATE_KEY } from "../config/config.js";

if (!WALLET_PRIVATE_KEY) {
  throw new Error("Не указан  WALLET_PRIVATE_KEY");
}

export const wallet = Keypair.fromSecretKey(bs58.decode(WALLET_PRIVATE_KEY));
