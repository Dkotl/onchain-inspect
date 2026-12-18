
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
import { db } from "../../database/db.js";
import {
  COMMITMENT,
  connection,
  pumpSdk,
  wallet,
} from "./conections.js";
import { deleteToken, finishBuy, reserveBuy, resetBuy } from "./db-query.js";
import { Candidate } from "./types.js";
import { getSdkSlippage, getTokenBalance } from "./utils.js";

const BUY_CONFIRM_TIMEOUT_MS = 2_000;
const BUY_POLL_INTERVAL_MS = 200;

export async function buyToken(token: Candidate): Promise<void> {
  const reservation = reserveBuy.run(BUY_AMOUNT_SOL, token.mint);

  if (!reservation.changes) return;

  console.log(`\n🟢 BUY: ${token.symbol ?? token.mint}`);

  const mint = new PublicKey(token.mint);
  let signature: string | null = null;

  try {
    const before = await getTokenBalance(mint);
    const mintInfo = await connection.getAccountInfo(mint, COMMITMENT);

    if (!mintInfo) throw new Error("Mint не найден");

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

    if (state.bondingCurve.complete) {
      console.warn(`⏭️ BUY пропущен: bonding curve завершена (${token.mint})`);
      deleteToken.run(token.mint);
      return;
    }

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

    signature = await connection.sendTransaction(transaction, {
      skipPreflight: false,
      preflightCommitment: COMMITMENT,
      maxRetries: 3,
    });

    db.prepare(`
      UPDATE tokens
      SET buy_signature = ?
      WHERE mint = ?
        AND position_status = 'buying'
    `).run(signature, token.mint);

    console.log("📨 BUY отправлен:", signature);

    // Ждём подтверждения не более 2 секунд.
    const deadline = Date.now() + BUY_CONFIRM_TIMEOUT_MS;
    let confirmed = false;

    while (Date.now() < deadline) {
      const result = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });

      const status = result.value[0];

      if (status?.err) {
        throw new Error(
          `BUY завершился ошибкой: ${JSON.stringify(status.err)}`,
        );
      }

      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      ) {
        confirmed = true;
        break;
      }

      await new Promise((resolve) =>
        setTimeout(resolve, BUY_POLL_INTERVAL_MS),
      );
    }

    if (!confirmed) {
      throw new Error(
        `BUY не подтверждён за ${BUY_CONFIRM_TIMEOUT_MS / 1000} секунды`,
      );
    }

    const after = await getTokenBalance(mint);
    const received = after.sub(before);

    if (received.lte(new BN(0))) {
      throw new Error(
        "BUY подтверждён, но баланс токенов не увеличился. Нужна ручная проверка.",
      );
    }

    const openedAt = new Date().toISOString();

    finishBuy.run(
      BUY_AMOUNT_SOL,
      received.toString(),
      signature,
      openedAt,
      token.mint,
    );

    console.log("✅ ПОКУПКА УСПЕШНА");
    console.log("Token:", token.symbol ?? token.mint);
    console.log("Amount:", received.toString());
    console.log("SOL:", BUY_AMOUNT_SOL);
    console.log("Signature:", signature);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    console.error(`❌ Ошибка BUY ${token.mint}:`, message);

    if (!signature) {
      resetBuy.run(token.mint);
    } else {
      console.warn(
        `⚠️ BUY отправлен (${signature}), но результат не подтверждён. ` +
        "Позиция оставлена buying для ручной проверки.",
      );
    }
  }
}
