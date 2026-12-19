import { PUMP_SDK } from "@pump-fun/pump-sdk";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import BN from "bn.js";

import { pumpSdk } from "../connections/connect_pump_sdk.js";
import { connection } from "../connections/connect_rpc.js";
import { wallet } from "../connections/connect_wallet.js";
import { getCachedGlobal } from "../lib/pupm_cache.js";
import { getSdkSlippage, getTokenBalance } from "../lib/utils.js";

const SELL_CONFIRM_TIMEOUT_MS = 12_000;
const SELL_POLL_INTERVAL_MS = 6_000;
const MAX_SELL_ATTEMPTS = 3;

export async function sellToken(
  mintString: string,
  attempt = 1,
): Promise<void> {
  const mint = new PublicKey(mintString);
  let signature: string | null = null;

  try {
    const balance = await getTokenBalance(mint);

    if (balance.isZero()) {
      console.log(
        `ℹ️ Баланс ${mintString} уже равен нулю. Продажа не требуется.`,
      );
      return;
    }

    const mintInfo = await connection.getAccountInfo(mint, "confirmed");

    if (!mintInfo) {
      throw new Error("Mint account не найден");
    }

    const tokenProgram = mintInfo.owner;

    if (
      !tokenProgram.equals(TOKEN_PROGRAM_ID) &&
      !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)
    ) {
      throw new Error("Неизвестная Token Program");
    }

    const [global, sellState] = await Promise.all([
      getCachedGlobal(),
      pumpSdk.fetchSellState(mint, wallet.publicKey, tokenProgram),
    ]);

    if (sellState.bondingCurve.complete) {
      throw new Error(
        "Bonding curve завершена. Токен мог мигрировать в PumpSwap.",
      );
    }

    const instructions = await PUMP_SDK.sellV2Instructions({
      global,
      bondingCurveAccountInfo: sellState.bondingCurveAccountInfo,
      bondingCurve: sellState.bondingCurve,
      mint,
      user: wallet.publicKey,
      amount: balance,
      quoteAmount: new BN(0),
      slippage: getSdkSlippage(),
      tokenProgram,
      quoteTokenProgram: sellState.quoteTokenProgram,
    });

    if (!Array.isArray(instructions) || instructions.length === 0) {
      throw new Error("Pump SDK не вернул инструкции продажи");
    }

    const latest = await connection.getLatestBlockhash("confirmed");

    const message = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: latest.blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({
          units: 200_000,
        }),
        ...instructions,
      ],
    }).compileToV0Message();

    const transaction = new VersionedTransaction(message);
    transaction.sign([wallet]);

    signature = await connection.sendTransaction(transaction, {
      skipPreflight: true,
      maxRetries: 3,
    });

    console.log(
      `📤 SELL отправлен (попытка ${attempt}/${MAX_SELL_ATTEMPTS}) ${mintString}: ${signature}`,
    );

    const deadline = Date.now() + SELL_CONFIRM_TIMEOUT_MS;
    let confirmed = false;

    while (Date.now() < deadline) {
      const result = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });

      const status = result.value[0];

      if (status?.err) {
        throw new Error(
          `SELL завершился ошибкой в сети: ${JSON.stringify(status.err)}`,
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
        setTimeout(resolve, SELL_POLL_INTERVAL_MS),
      );
    }

    if (!confirmed) {
      throw new Error(
        `Таймаут подтверждения SELL (${SELL_CONFIRM_TIMEOUT_MS / 1000}с)`,
      );
    }

    console.log(`✅ Позиция закрыта ${mintString}: ${signature}`);
  } catch (error) {
    console.error(
      `❌ Ошибка продажи ${mintString} (попытка ${attempt}):`,
      error instanceof Error ? error.message : error,
    );

    const currentBalance = await getTokenBalance(mint).catch(() => null);

    if (currentBalance && currentBalance.isZero()) {
      console.log(`✅ Токены ${mintString} фактически проданы.`);
      return;
    }

    if (attempt < MAX_SELL_ATTEMPTS) {
      console.log(`🔄 Токены остались на балансе, повторяем продажу...`);

      await new Promise((resolve) => setTimeout(resolve, 1500));

      return sellToken(mintString, attempt + 1);
    }

    console.error(
      `⚠️ Не удалось продать ${mintString} после ${MAX_SELL_ATTEMPTS} попыток.`,
    );
  }
}
