import { db, saveTokenAnalytics } from "../database/db.js";

import { TOKEN_CHECK_DELAY_MS, TOKEN_CHECK_INTERVAL_MS } from "../config.js";

import { calculateTokenAnalytics } from "./analytics.js";
import { filterTokens } from "./filter-tokens.js";
import { checkTokenSecurity } from "./security.js";
import { collectTokenTransactions } from "./transactions.js";

// Берём токены, которые уже достигли возраста двух минут
// и ещё не прошли проверку безопасности или не получили аналитику.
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

async function checkTokens() {
  // Не допускаем параллельного запуска двух циклов.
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
      console.log("⏳ Нет токенов для проверки");
      return;
    }

    console.log(`\n🔎 Токенов в очереди: ${tokens.length}`);

    for (const token of tokens) {
      console.log("--------------------------------");
      console.log("Name:", token.name);
      console.log("Symbol:", token.symbol);
      console.log("Mint:", token.mint);

      try {
        // Если безопасность уже проверена, повторно не проверяем.
        let securityPassed = token.security_status === "passed";

        if (!securityPassed) {
          securityPassed = await checkTokenSecurity(token.mint);
        }

        // Если проверка не пройдена, переходим к следующему токену.
        if (!securityPassed) {
          continue;
        }

        // Получаем сделки за первые две минуты после создания.
        const { trades, creationTime } = await collectTokenTransactions(
          token.mint,
        );

        // Рассчитываем аналитические показатели.
        const analytics = calculateTokenAnalytics(trades, creationTime);

        // Сохраняем только готовый JSON, без сырых транзакций.
        saveTokenAnalytics(token.mint, analytics);

        console.log("✅ Аналитика сохранена");
        console.log("Покупок:", analytics.total_buys);
        console.log("Продаж:", analytics.total_sells);
        console.log("Объём BUY:", analytics.buy_volume_sol, "SOL");
        console.log("Объём SELL:", analytics.sell_volume_sol, "SOL");
        console.log("Уникальных участников:", analytics.unique_traders);
      } catch (error) {
        console.error(
          `⚠️ Ошибка обработки токена ${token.mint}:`,
          error instanceof Error ? error.message : error,
        );
      }

      // Небольшая пауза между токенами.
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
  console.log("🟢 Мониторинг токенов запущен");

  const runCycle = async () => {
    await checkTokens();

    if (filter) {
      filterTokens();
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
}
