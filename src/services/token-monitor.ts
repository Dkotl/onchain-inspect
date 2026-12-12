import { db } from "../database/db.js";

import {
  TOKEN_CHECK_DELAY_MS,
  TOKEN_CHECK_INTERVAL_MS,
} from "../config.js";

import { checkTokenSecurity } from "./security.js";
import { collectTokenTransactions } from "./transactions.js";

const getPendingTokens = db.prepare(`
  SELECT mint, name, symbol, received_at, security_status
  FROM tokens
  WHERE
    received_at <= ?
    AND (
      security_status = 'pending'
      OR (
        security_status = 'passed'
        AND transactions_json IS NULL
      )
    )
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
      security_status: string;
    }[];

    if (tokens.length === 0) {
      console.log("⏳ Нет токенов для проверки");
      return;
    }

    console.log(`\n🔎 Токенов в очереди: ${tokens.length}`);

    for (const token of tokens) {
      console.log("--------------------------------");
      console.log("Name:", token.name);
      console.log("Symbol:", token.symbol);
      console.log("Mint:", token.mint);

      let securityPassed = token.security_status === "passed";

      if (!securityPassed) {
        securityPassed = await checkTokenSecurity(token.mint);
      }

      if (!securityPassed) {
        continue;
      }

      try {
        await collectTokenTransactions(token.mint);
      } catch (error) {
        console.error(
          `⚠️ Ошибка сбора транзакций ${token.mint}:`,
          error instanceof Error ? error.message : error,
        );
      }

      // Пауза между токенами
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (error) {
    console.error("Ошибка мониторинга:", error);
  } finally {
    isChecking = false;
  }
}

export function startTokenMonitor() {
  console.log("🟢 Мониторинг токенов запущен");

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
