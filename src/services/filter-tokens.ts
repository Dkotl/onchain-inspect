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
  unique_buyers?: number;
}

const MIN_UNIQUE_BUYERS = 5;
const MAX_DRAWDOWN_PERCENT = -30;

function getMaxDrawdown(priceHistoryJson: string | null): number | null {
  if (!priceHistoryJson) return null;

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

const markTokenChecked = db.prepare(`
  UPDATE tokens
  SET strategy_checked_at = ?
  WHERE mint = ?
`);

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
  const reasons: string[] = [];

  const uniqueBuyers = analytics.unique_buyers;

  if (
    typeof uniqueBuyers !== "number" ||
    !Number.isFinite(uniqueBuyers) ||
    uniqueBuyers < MIN_UNIQUE_BUYERS
  ) {
    reasons.push(
      `unique_buyers=${uniqueBuyers}, требуется >= ${MIN_UNIQUE_BUYERS}`,
    );
  }

  if (
    maxDrawdown !== null &&
    maxDrawdown <= MAX_DRAWDOWN_PERCENT
  ) {
    reasons.push(
      `max_drawdown=${maxDrawdown.toFixed(2)}%, допустимо не ниже -30%`,
    );
  }

  return {
    passed: reasons.length === 0,
    reasons,
  };
}

export function filterTokens() {
  const tokens = getPendingTokens.all() as TokenRow[];

  if (tokens.length === 0) return;

  let passedCount = 0;
  let deletedCount = 0;
  let errorCount = 0;

  const checkedAt = new Date().toISOString();

  for (const token of tokens) {
    try {
      const analytics = JSON.parse(
        token.analytics_json,
      ) as TokenAnalytics;

      const maxDrawdown = getMaxDrawdown(
        token.price_history_json,
      );

      const result = passesStrategy(analytics, maxDrawdown);

      if (result.passed) {
        markTokenChecked.run(checkedAt, token.mint);
        passedCount++;
      } else {
        deleteToken.run(token.mint);
        deletedCount++;
      }
    } catch (error) {
      errorCount++;

      console.error(
        `⚠️ Ошибка обработки ${token.mint}. Токен оставлен в базе, отметка не установлена:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}
