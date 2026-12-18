import {
  db,
  saveTokenAnalytics,
  saveTokenTransactionHistory,
} from "../database/db.js";

import {
  TOKEN_CHECK_DELAY_MS,
  TOKEN_CHECK_INTERVAL_MS,
} from "../config.js";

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
  WHERE received_at <= ?
    AND strategy_checked_at IS NULL
    AND position_status IS NULL
    AND (
      security_status = 'pending'
      OR (
        security_status = 'passed'
        AND analytics_json IS NULL
      )
    )
  ORDER BY received_at ASC
`);

const rejectToken = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
    AND position_status IS NULL
`);

let timer: NodeJS.Timeout | undefined;
let isChecking = false;
let isCycleRunning = false;

async function checkTokens(): Promise<void> {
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

    for (const token of tokens) {
      try {
        console.log(`\n🔎 Проверка ${token.name ?? token.mint}`);

        let securityPassed = token.security_status === "passed";

        if (!securityPassed) {
          securityPassed = await checkTokenSecurity(token.mint);
        }

        if (!securityPassed) {
          rejectToken.run(token.mint);
          continue;
        }

        const { trades, creationTime } =
          await collectTokenTransactions(token.mint);

        saveTokenTransactionHistory(
          token.mint,
          trades,
          creationTime,
        );

        const analytics = calculateTokenAnalytics(
          trades,
          creationTime,
        );

        saveTokenAnalytics(
          token.mint,
          analytics,
          trades,
          creationTime,
        );

        console.log(
          `📊 История получена: ${token.mint}, операций: ${trades.length}`,
        );
      } catch (error) {
        console.error(
          `⛔ Токен пропущен ${token.mint}:`,
          error instanceof Error ? error.message : error,
        );

        // Fail closed: не повторяем запросы для этого токена.
        rejectToken.run(token.mint);
      }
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
}): void {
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

export function stopTokenMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }

  stopTrading();
}
