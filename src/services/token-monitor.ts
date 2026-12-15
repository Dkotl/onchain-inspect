import {
  db,
  saveTokenAnalytics,
  saveTokenTransactionHistory,
} from "../database/db.js";

import { TOKEN_CHECK_DELAY_MS, TOKEN_CHECK_INTERVAL_MS } from "../config.js";

import { calculateTokenAnalytics } from "./analytics.js";
import { filterTokens } from "./filter-tokens.js";
import { checkTokenSecurity } from "./security.js";
import { collectTokenTransactions } from "./transactions.js";

import {
  processTradeCandidates,
  startTrading,
  stopTrading,
} from "./trading/trading.js";

const getPendingTokens = db.prepare(`
  SELECT mint, name, symbol, received_at, security_status
  FROM tokens
  WHERE
    received_at <= ?
    AND (
      security_status = 'pending'
      OR (
        security_status = 'passed'
        AND analytics_json IS NULL
      )
    )
  ORDER BY received_at ASC
`);

let timer: NodeJS.Timeout | undefined;

let isChecking = false;
let isCycleRunning = false;

async function checkTokens() {
  if (isChecking) return;

  isChecking = true;

  try {
    const checkTime = Date.now() - TOKEN_CHECK_DELAY_MS;

    const tokens = getPendingTokens.all(new Date(checkTime).toISOString()) as {
      mint: string;
      name: string | null;
      symbol: string | null;
      received_at: string;
      security_status: string;
    }[];

    if (tokens.length === 0) {
      // console.log("⏳ Нет токенов для проверки");
      return;
    }

    // console.log(`\n🔎 Токенов в очереди: ${tokens.length}`);

    for (const token of tokens) {
      // console.log("--------------------------------");
      // console.log("Name:", token.name);
      // console.log("Symbol:", token.symbol);
      // console.log("Mint:", token.mint);

      try {
        let securityPassed = token.security_status === "passed";

        if (!securityPassed) {
          securityPassed = await checkTokenSecurity(token.mint);
        }

        if (!securityPassed) {
          continue;
        }

        const { trades, creationTime } = await collectTokenTransactions(
          token.mint,
        );
        saveTokenTransactionHistory(token.mint, trades, creationTime);
        const analytics = calculateTokenAnalytics(trades, creationTime);

        saveTokenAnalytics(token.mint, analytics);

        // console.log("✅ Аналитика сохранена");
        // console.log("Покупок:", analytics.total_buys);
        // console.log("Продаж:", analytics.total_sells);
        // console.log("Объём BUY:", analytics.buy_volume_sol, "SOL");
        // console.log("Объём SELL:", analytics.sell_volume_sol, "SOL");
        // console.log("Уникальных участников:", analytics.unique_traders);
      } catch (error) {
        console.error(
          `⚠️ Ошибка обработки ${token.mint}:`,
          error instanceof Error ? error.message : error,
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (error) {
    console.error("Ошибка мониторинга:", error);
  } finally {
    isChecking = false;
  }
}

export function startTokenMonitor({
  filter,
  trade,
}: {
  filter: boolean;
  trade: boolean;
}) {
  // console.log("🟢 Мониторинг токенов запущен");

  if (trade) {
    void startTrading();
  }

  const runCycle = async () => {
    if (isCycleRunning) return;

    isCycleRunning = true;

    try {
      await checkTokens();

      if (filter) {
        filterTokens();
      }

      if (trade) {
        await processTradeCandidates();
      }
    } catch (error) {
      console.error(
        "Ошибка цикла:",
        error instanceof Error ? error.message : error,
      );
    } finally {
      isCycleRunning = false;
    }
  };

  void runCycle();

  timer = setInterval(() => {
    void runCycle();
  }, TOKEN_CHECK_INTERVAL_MS);
}

export function stopTokenMonitor() {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }

  stopTrading();
}
