
import { HELIUS_API_KEY, HELIUS_RPC_URL } from "./config.js";

import {
  connectPumpPortal,
  disconnectPumpPortal,
  type NewTokenEvent,
} from "./services/pumpportal.js";

import { checkStrategy } from "./services/strategy.js";
import { buyToken } from "./services/trading/bye.js";
import { sellToken } from "./services/trading/sell.js";

import { sellAllTokens } from "./services/trading/sell_all_wallet_tokens.js";

import type { Candidate } from "./services/trading/types.js";

import { delay } from "./services/trading/utils.js";
import { collectTokenTransactions } from "./services/transactions.js";

const CONFIG = {
  heliusApiKey: HELIUS_API_KEY,
  heliusRpcUrl: HELIUS_RPC_URL,

  windowSeconds: 5,
  scanLimit: 100,
  timeoutMs: 20_000,

  buyDelayMs: 0,
  sellDelayMs: 60_000,
};

async function inspectNewToken(token: NewTokenEvent) {
  try {

    await delay(5_000);

    const { trades, creationTime } = await collectTokenTransactions({
      mint: token.mint,
      creationSignature: token.signature,
      heliusApiKey: CONFIG.heliusApiKey,
      heliusRpcUrl: CONFIG.heliusRpcUrl,
      windowSeconds: CONFIG.windowSeconds,
      scanLimit: CONFIG.scanLimit,
      timeoutMs: CONFIG.timeoutMs,
    });

    const result = checkStrategy(trades, creationTime);

    if (!result.passed) {
      return;
    }

    console.log(`🟢 TOKEN PASSED: ${token.symbol}`);
    console.log(`\n🚀 Начинаем BUY: ${token.symbol}`);

    const candidate = token as Candidate;

    await buyToken(candidate);

    console.log(`⏱ Ожидаем 60 секунд до продажи: ${token.symbol}`);

    await delay(CONFIG.sellDelayMs);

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

async function main() {
  try {
    // Первоначальная распродажа токенов
    await sellAllTokens();

    // Подключаем PumpPortal
    connectPumpPortal((token) => {
      // Каждый токен обрабатывается независимо
      void inspectNewToken(token);
    });

    console.log("🟢 Бот запущен. Ожидаем новые токены...");

    process.on("SIGINT", () => {
      console.log("\nОстанавливаем бота...");

      disconnectPumpPortal();

      process.exit(0);
    });

  } catch (e) {
    console.error(
      "❌ Ошибка main:",
      e instanceof Error ? e.message : e,
    );
  }
}

main();

