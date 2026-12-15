import { db } from "../database/db.js";

interface TokenRow {
  mint: string;
  name: string | null;
  symbol: string | null;
  analytics_json: string;
  price_history_json: string | null;
}
interface PriceHistory {
  SOL?: {
    summary?: {
      transaction_count?: number;
      max_drawdown_percent?: number;
    };
  };
  USDC?: {
    summary?: {
      transaction_count?: number;
      max_drawdown_percent?: number;
    };
  };
}
interface TokenAnalytics {
  total_transactions?: number;
  total_buys?: number;
  repeat_buyers?: number;
  unique_buyers?: number;
}

const MIN_TRANSACTIONS = 10;
const MAX_TRANSACTIONS = 80;
const MIN_BUYS = 5;
const MIN_REPEAT_BUYERS = 2;
const MIN_UNIQUE_BUYERS = 5;
const MAX_DRAWDOWN_PERCENT = -30;

function getMaxDrawdown(priceHistoryJson: string | null): number | null {
  if (!priceHistoryJson) {
    return null;
  }

  const history = JSON.parse(priceHistoryJson) as PriceHistory;

  // Предпочитаем SOL, если по нему есть сделки.
  const sol = history.SOL?.summary;

  if (
    sol &&
    (sol.transaction_count ?? 0) > 0 &&
    typeof sol.max_drawdown_percent === "number" &&
    Number.isFinite(sol.max_drawdown_percent)
  ) {
    return sol.max_drawdown_percent;
  }

  // Если SOL-сделок нет, используем USDC.
  const usdc = history.USDC?.summary;

  if (
    usdc &&
    (usdc.transaction_count ?? 0) > 0 &&
    typeof usdc.max_drawdown_percent === "number" &&
    Number.isFinite(usdc.max_drawdown_percent)
  ) {
    return usdc.max_drawdown_percent;
  }

  return null;
}
// Получаем только токены:
// 1. Прошедшие проверку безопасности.
// 2. Имеющие готовую аналитику.
// 3. Ещё не проверенные торговой стратегией.
const getPendingTokens = db.prepare(`
  SELECT
    mint,
    name,
    symbol,
    analytics_json,
    price_history_json
  FROM tokens
  WHERE
    security_status = 'passed'
    AND analytics_json IS NOT NULL
    AND strategy_checked_at IS NULL
  ORDER BY received_at ASC
`);
// Оставляем прошедший токен и отмечаем время проверки.
const markTokenChecked = db.prepare(`
  UPDATE tokens
  SET strategy_checked_at = ?
  WHERE mint = ?
`);

// Удаляем токен, не прошедший фильтр.
const deleteToken = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
`);

function passesStrategy(
  analytics: TokenAnalytics,
  maxDrawdown: number | null,
): {
  passed: boolean;
  reasons: string[];
} {
  const transactions = analytics.total_transactions;
  const buys = analytics.total_buys;
  const repeatBuyers = analytics.repeat_buyers;
  const uniqueBuyers = analytics.unique_buyers;

  const reasons: string[] = [];
  if (maxDrawdown !== null && maxDrawdown <= MAX_DRAWDOWN_PERCENT) {
    reasons.push(
      `max_drawdown=${maxDrawdown.toFixed(2)}%, допустимо не ниже -30%`,
    );
  }
  if (
    typeof transactions !== "number" ||
    !Number.isFinite(transactions) ||
    transactions < MIN_TRANSACTIONS ||
    transactions > MAX_TRANSACTIONS
  ) {
    reasons.push(
      `total_transactions=${transactions}, требуется ${MIN_TRANSACTIONS}-${MAX_TRANSACTIONS}`,
    );
  }

  if (typeof buys !== "number" || !Number.isFinite(buys) || buys < MIN_BUYS) {
    reasons.push(`total_buys=${buys}, требуется >= ${MIN_BUYS}`);
  }

  if (
    typeof repeatBuyers !== "number" ||
    !Number.isFinite(repeatBuyers) ||
    repeatBuyers < MIN_REPEAT_BUYERS
  ) {
    reasons.push(
      `repeat_buyers=${repeatBuyers}, требуется >= ${MIN_REPEAT_BUYERS}`,
    );
  }

  if (
    typeof uniqueBuyers !== "number" ||
    !Number.isFinite(uniqueBuyers) ||
    uniqueBuyers < MIN_UNIQUE_BUYERS
  ) {
    reasons.push(
      `unique_buyers=${uniqueBuyers}, требуется >= ${MIN_UNIQUE_BUYERS}`,
    );
  }

  return {
    passed: reasons.length === 0,
    reasons,
  };
}

export function filterTokens() {
  const tokens = getPendingTokens.all() as TokenRow[];

  // console.log(`\n🔎 Токенов для проверки: ${tokens.length}`);

  if (tokens.length === 0) {
    // console.log("Нет токенов для проверки.");
    return;
  }

  let passedCount = 0;
  let deletedCount = 0;
  let errorCount = 0;

  const checkedAt = new Date().toISOString();

  for (const token of tokens) {
    // console.log("\n--------------------------------");
    // console.log("Name:", token.name);
    // console.log("Symbol:", token.symbol);
    // console.log("Mint:", token.mint);

    try {
      const analytics = JSON.parse(token.analytics_json) as TokenAnalytics;

      const maxDrawdown = getMaxDrawdown(token.price_history_json);

      const result = passesStrategy(analytics, maxDrawdown);

      if (result.passed) {
        markTokenChecked.run(checkedAt, token.mint);

        passedCount++;

        // console.log("✅ ТОКЕН ПРОШЁЛ ФИЛЬТР");
        // console.log("Transactions:", analytics.total_transactions);
        // console.log("Buys:", analytics.total_buys);
        // console.log("Repeat buyers:", analytics.repeat_buyers);
        // console.log("Unique buyers:", analytics.unique_buyers);
      } else {
        deleteToken.run(token.mint);

        deletedCount++;

        // console.log("❌ ТОКЕН НЕ ПРОШЁЛ ФИЛЬТР");
        for (const reason of result.reasons) {
          // console.log(" -", reason);
        }

        // console.log("🗑 Токен удалён из базы");
      }
    } catch (error) {
      errorCount++;

      console.error(
        `⚠️ Ошибка обработки ${token.mint}. Токен оставлен в базе, отметка не установлена:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  // console.log("\n================================");
  // console.log("🏁 ПРОВЕРКА ЗАВЕРШЕНА");
  // console.log("Всего обработано:", tokens.length);
  // console.log("Прошли фильтр:", passedCount);
  // console.log("Удалено:", deletedCount);
  // console.log("Ошибки:", errorCount);
  // console.log("================================\n");
}
