import { db } from "../database/db.js";

import {
  TOKEN_CHECK_DELAY_MS,
  TOKEN_CHECK_INTERVAL_MS,
} from "../config.js";

import { checkTokenSecurity } from "./security.js";

const getPendingTokens = db.prepare(`
  SELECT mint, name, symbol, received_at
  FROM tokens
  WHERE
    security_status = 'pending'
    AND received_at <= ?
  ORDER BY received_at ASC
`);

let timer: NodeJS.Timeout | undefined;
let isChecking = false;

async function checkTokens() {
  if (isChecking) return;

  isChecking = true;

  try {
    const checkTime = Date.now() - TOKEN_CHECK_DELAY_MS;

    const tokens = getPendingTokens.all(
      new Date(checkTime).toISOString(),
    ) as {
      mint: string;
      name: string | null;
      symbol: string | null;
      received_at: string;
    }[];

    if (tokens.length === 0) {
      console.log("⏳ Нет токенов для проверки");
      return;
    }

    console.log(`\n🔎 Токенов для проверки: ${tokens.length}`);

    for (const token of tokens) {
      console.log("--------------------------------");
      console.log("Name:", token.name);
      console.log("Symbol:", token.symbol);
      console.log("Mint:", token.mint);

      await checkTokenSecurity(token.mint);

      // Небольшая пауза между запросами к Helius
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (error) {
    console.error("Ошибка мониторинга:", error);
  } finally {
    isChecking = false;
  }
}

export function startTokenMonitor() {
  console.log("🟢 Мониторинг безопасности запущен");

  void checkTokens();

  timer = setInterval(() => {
    void checkTokens();
  }, TOKEN_CHECK_INTERVAL_MS);
}

export function stopTokenMonitor() {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
