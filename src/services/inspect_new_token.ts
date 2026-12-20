import { buyToken } from "../actions/bue_token.js";
import { sellToken } from "../actions/sell_token.js";
import { CONFIG } from "../config/config.js";
import { NewTokenEvent } from "../lib/types.js";
import { delay } from "../lib/utils.js";
import { checkStrategy } from "../strategy/strategy.js";
import { collectTokenTransactions } from "./get_token_transactions.js";

export async function inspectNewToken(
  token: NewTokenEvent,
  trade_CONFIG: typeof CONFIG,
): Promise<void> {
  try {
    const tokenCreationTime = Math.floor(Date.now() / 1000);
    await delay(trade_CONFIG.buyDelayMs);

    const { trades } = await collectTokenTransactions({
      mint: token.mint,
      creationTime: tokenCreationTime,
      heliusApiKey: trade_CONFIG.heliusApiKey,
      windowSeconds: trade_CONFIG.buyDelayMs / 1000,
      allPages: false,
    });

    const result = checkStrategy(trades, tokenCreationTime);

    if (!result.passed) {
      return;
    }

    console.log(`🟢 TOKEN PASSED: ${token.symbol}`);
    console.log(`\n🚀 Начинаем BUY: ${token.symbol}`);

    const candidate = token;

    await buyToken(candidate, trade_CONFIG.buyAmountSol);

    console.log(
      `⏱ Ожидаем ${trade_CONFIG.sellDelayMs / 1000} секунд до продажи: ${token.symbol}`,
    );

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
