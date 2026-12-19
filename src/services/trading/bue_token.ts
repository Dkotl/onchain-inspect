
import { getBuyTokenAmountFromSolAmount, PUMP_SDK } from "@pump-fun/pump-sdk";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import { BUY_AMOUNT_SOL } from "../../config.js";
import { getSdkSlippage } from "../../utils.js";
import { pumpSdk } from "../connections/connect_pump_sdk.js";
import { COMMITMENT, connection } from "../connections/connect_rpc.js";
import { wallet } from "../connections/connect_wallet.js";
import { NewTokenEvent } from "./types.js";
 "../connections/connect_rpc.js";

// Защита от повторной покупки одного mint в рамках процесса
const buyingTokens = new Set<string>();

export async function buyToken(token: NewTokenEvent): Promise<boolean> {
  if (buyingTokens.has(token.mint)) {
    console.log(`⚠️ Покупка ${token.mint} уже выполняется`);
    return false;
  }

  buyingTokens.add(token.mint);

  console.log(`\n🟢 BUY: ${token.symbol ?? token.mint}`);

  const mint = new PublicKey(token.mint);

  try {
    const mintInfo = await connection.getAccountInfo(mint, COMMITMENT);

    if (!mintInfo) {
      throw new Error("Mint не найден");
    }

    const tokenProgram = mintInfo.owner;

    if (
      !tokenProgram.equals(TOKEN_PROGRAM_ID) &&
      !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)
    ) {
      throw new Error("Неизвестная token program");
    }

    const [global, feeConfig, state] = await Promise.all([
      pumpSdk.fetchGlobal(),
      pumpSdk.fetchFeeConfig(),
      pumpSdk.fetchBuyState(mint, wallet.publicKey, tokenProgram),
    ]);

    const solAmount = new BN(
      Math.round(BUY_AMOUNT_SOL * LAMPORTS_PER_SOL),
    );

    const amount = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: state.bondingCurve.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: solAmount,
      quoteMint: NATIVE_MINT,
    });

    const instructions = await PUMP_SDK.buyV2Instructions({
      global,
      bondingCurveAccountInfo: state.bondingCurveAccountInfo,
      bondingCurve: state.bondingCurve,
      associatedUserAccountInfo: state.associatedUserAccountInfo,
      mint,
      user: wallet.publicKey,
      amount,
      quoteAmount: solAmount,
      slippage: getSdkSlippage(),
      tokenProgram,
    });

    if (!instructions.length) {
      throw new Error("Pump SDK не вернул инструкции");
    }

    const latest = await connection.getLatestBlockhash(COMMITMENT);

    const message = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: latest.blockhash,
      instructions,
    }).compileToV0Message();

    const transaction = new VersionedTransaction(message);
    transaction.sign([wallet]);

    const signature = await connection.sendTransaction(transaction, {
      skipPreflight: true,
      maxRetries: 3,
    });

    console.log("📨 BUY отправлен:", signature);
    console.log("Token:", token.symbol ?? token.mint);
    console.log("Estimated Amount:", amount.toString());
    console.log("SOL:", BUY_AMOUNT_SOL);

    return true;

  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    console.error(`❌ Ошибка BUY ${token.mint}:`, message);

    return false;
  }
}

