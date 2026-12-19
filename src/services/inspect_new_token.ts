import { CONFIG } from "../config.js";
import { delay } from "../utils.js";
import { checkStrategy } from "./strategy.js";
import { buyToken } from "./trading/bue_token.js";
import { sellToken } from "./trading/sell_token.js";
import { NewTokenEvent } from "./trading/types.js";
import { collectTokenTransactions } from "./transactions.js";

export async function inspectNewToken(token: NewTokenEvent , trade_CONFIG: typeof CONFIG): Promise<void> {
  try {
    await delay(trade_CONFIG.buyDelayMs);

    const { trades, creationTime } = await collectTokenTransactions({
      mint: token.mint,
      creationSignature: token.signature,
      heliusApiKey: trade_CONFIG.heliusApiKey,
      heliusRpcUrl: trade_CONFIG.heliusRpcUrl,
      windowSeconds: trade_CONFIG.windowSeconds,
      scanLimit: trade_CONFIG.scanLimit,
      timeoutMs: trade_CONFIG.timeoutMs,
    });

    const result = checkStrategy(trades, creationTime);

    if (!result.passed) {
      return;
    }

    console.log(`🟢 TOKEN PASSED: ${token.symbol}`);
    console.log(`\n🚀 Начинаем BUY: ${token.symbol}`);

    const candidate = token;

    await buyToken(candidate);

    console.log(`⏱ Ожидаем ${trade_CONFIG.sellDelayMs/1000} секунд до продажи: ${token.symbol}`);

    await delay(trade_CONFIG.sellDelayMs);

    console.log(`\n🔴 Начинаем SELL: ${token.symbol}`);

    await sellToken(token.mint);

    console.log(`✅ Цикл завершён: ${token.symbol}`);

  } catch (e) {
    console.error(
      `❌ Ошибка по ${token.mint}:`,
      e instanceof Error ? e.message : e,
    );
  }
}
