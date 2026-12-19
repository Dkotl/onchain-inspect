import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { SLIPPAGE } from "./config.js";
import { COMMITMENT, connection } from "./services/connections/connect_rpc.js";
import { wallet } from "./services/connections/connect_wallet.js";

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
export function getSdkSlippage(): number {
  const fraction = SLIPPAGE > 1 ? SLIPPAGE / 100 : SLIPPAGE;

  if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) {
    throw new Error(`Некорректный SLIPPAGE: ${SLIPPAGE}`);
  }

  return fraction * 100;
}
export async function getTokenBalance(mint: PublicKey): Promise<BN> {
  const mintInfo = await connection.getAccountInfo(mint, COMMITMENT);

  if (!mintInfo) {
    throw new Error(`Mint не найден: ${mint.toBase58()}`);
  }

  const tokenProgram = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)
    ? TOKEN_2022_PROGRAM_ID
    : mintInfo.owner.equals(TOKEN_PROGRAM_ID)
      ? TOKEN_PROGRAM_ID
      : null;

  if (!tokenProgram) {
    throw new Error("Неизвестная token program");
  }

  const ata = await getAssociatedTokenAddress(
    mint,
    wallet.publicKey,
    false,
    tokenProgram,
  );

  const ataInfo = await connection.getAccountInfo(ata, COMMITMENT);

  // ATA ещё не создан — баланс равен нулю
  if (!ataInfo) {
    return new BN(0);
  }

  const balance = await connection.getTokenAccountBalance(ata, COMMITMENT);

  return new BN(balance.value.amount);
}
