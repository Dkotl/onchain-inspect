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
  POLL_INTERVAL_MS,
  pumpSdk,
  wallet,
} from "./conections.js";
import { deleteToken, finishBuy, reserveBuy, resetBuy } from "./db-query.js";
import { Candidate } from "./types.js";
import { delay, getSdkSlippage, getTokenBalance } from "./utils.js";

export async function buyToken(token: Candidate): Promise<void> {
  const reservation = reserveBuy.run(BUY_AMOUNT_SOL, token.mint);

  if (!reservation.changes) return;

  console.log(`\n🟢 BUY: ${token.symbol ?? token.mint}`);

  const mint = new PublicKey(token.mint);

  let signature: string | null = null;

  try {
    const before = await getTokenBalance(mint);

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

    if (state.bondingCurve.complete) {
      console.warn(
        `⏭️ BUY пропущен: bonding curve завершена (${token.symbol} ,${token.mint})`,
      );

      deleteToken.run(token.mint);
      return;
    }

    const solAmount = new BN(Math.round(BUY_AMOUNT_SOL * LAMPORTS_PER_SOL));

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

    // Сразу сохраняем подпись отправленной транзакции.
    db.prepare(
      `
      UPDATE tokens
      SET buy_signature = ?
      WHERE mint = ?
        AND position_status = 'buying'
    `,
    ).run(signature, token.mint);

    console.log("📨 BUY отправлен:", signature);

    // Ожидаем подтверждения транзакции.
    while (true) {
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
        break;
      }

      await delay(POLL_INTERVAL_MS);
    }

    // Получаем фактическое количество купленных токенов.
    const after = await getTokenBalance(mint);

    const received = after.sub(before);

    if (received.lte(new BN(0))) {
      throw new Error(
        "Транзакция подтверждена, но баланс токенов не увеличился. Требуется ручная сверка.",
      );
    }

    const openedAt = new Date().toISOString();

    // Записываем успешную покупку.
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

    const isSlippageError =
      message.includes("TooMuchSolRequired") ||
      message.includes("Error Number: 6002") ||
      message.includes("0x1772");

    if (isSlippageError && !signature) {
      console.warn(
        `⏭️ BUY пропущен: недостаточный slippage (${token.symbol ?? token.mint})`,
      );

      resetBuy.run(token.mint);
      return;
    }

    console.error(`❌ Ошибка BUY ${token.mint}:`, message);

    if (!signature) {
      resetBuy.run(token.mint);
    } else {
      console.warn(
        "⚠️ Транзакция отправлена. Статус buying сохранён для проверки.",
      );
    }
  }
}
