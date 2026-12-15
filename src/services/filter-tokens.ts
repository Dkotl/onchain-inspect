
import { db } from "../database/db.js";

interface TokenRow {
  mint: string;
  name: string | null;
  symbol: string | null;
  analytics_json: string;
  price_history_json: string | null;
}

interface PriceSummary {
  transaction_count?: number;
  max_drawdown_percent?: number;
  candle_count?: number;
}

interface PriceHistory {
  SOL?: {
    summary?: PriceSummary;
  };
  USDC?: {
    summary?: PriceSummary;
  };
}

interface TokenAnalytics {
  calculatedAt?: string;
  windowSeconds?: number;

  total_transactions?: number;
  total_buys?: number;
  total_sells?: number;

  unique_buyers?: number;
  unique_sellers?: number;
  unique_traders?: number;

  buy_volume_sol?: number;
  sell_volume_sol?: number;
  net_flow_sol?: number;

  top_5_buyers_share?: number;
  large_sell_volume_share?: number;

  fast_sellers_count?: number;
  buyers_turned_sellers?: number;
  round_trip_wallets?: number;
}

const FILTERS = {
  MIN_UNIQUE_BUYERS: 5,
  MIN_UNIQUE_TRADERS: 6,

  MIN_TRANSACTIONS: 8,
  MIN_BUYS: 4,

  MIN_BUY_VOLUME_SOL: 0.25,
  MIN_BUY_SELL_RATIO: 1.1,

  MAX_TOP_5_BUYERS_SHARE: 0.75,
  MAX_LARGE_SELL_VOLUME_SHARE: 0.70,

  MAX_FAST_SELLERS_SHARE: 0.40,
  MAX_BUYERS_TURNED_SELLERS_SHARE: 0.50,

  MAX_DRAWDOWN_PERCENT: -10,

  MIN_CANDLES_FOR_DRAWDOWN: 3,
  MAX_ANALYTICS_AGE_SECONDS: 180,
};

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

function isFiniteNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value)
  );
}

function getMetric(
  analytics: TokenAnalytics,
  key: keyof TokenAnalytics,
): number | null {
  const value = analytics[key];

  return isFiniteNumber(value) ? value : null;
}

function getMaxDrawdown(
  priceHistoryJson: string | null,
): number | null {
  if (!priceHistoryJson) return null;

  const history = JSON.parse(
    priceHistoryJson,
  ) as PriceHistory;

  const sol = history.SOL?.summary;

  if (
    sol &&
    (sol.transaction_count ?? 0) > 0 &&
    (sol.candle_count ?? 0) >=
      FILTERS.MIN_CANDLES_FOR_DRAWDOWN &&
    isFiniteNumber(sol.max_drawdown_percent)
  ) {
    return sol.max_drawdown_percent;
  }

  const usdc = history.USDC?.summary;

  if (
    usdc &&
    (usdc.transaction_count ?? 0) > 0 &&
    (usdc.candle_count ?? 0) >=
      FILTERS.MIN_CANDLES_FOR_DRAWDOWN &&
    isFiniteNumber(usdc.max_drawdown_percent)
  ) {
    return usdc.max_drawdown_percent;
  }

  return null;
}

function passesStrategy(
  analytics: TokenAnalytics,
  maxDrawdown: number | null,
): {
  passed: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];

  // 1. Проверяем свежесть аналитики.
  if (!analytics.calculatedAt) {
    reasons.push("Нет времени расчёта аналитики");
  } else {
    const calculatedAt = Date.parse(
      analytics.calculatedAt,
    );

    if (!Number.isFinite(calculatedAt)) {
      reasons.push("Некорректное время аналитики");
    } else {
      const ageSeconds =
        (Date.now() - calculatedAt) / 1000;

      if (
        ageSeconds >
        FILTERS.MAX_ANALYTICS_AGE_SECONDS
      ) {
        reasons.push(
          `Устаревшая аналитика: ${Math.round(ageSeconds)} сек.`,
        );
      }
    }
  }

  // 2. Проверяем количество сделок.
  const transactions = getMetric(
    analytics,
    "total_transactions",
  );

  if (
    transactions === null ||
    transactions < FILTERS.MIN_TRANSACTIONS
  ) {
    reasons.push(
      `Мало сделок: ${transactions}, минимум ${FILTERS.MIN_TRANSACTIONS}`,
    );
  }

  const buys = getMetric(analytics, "total_buys");

  if (
    buys === null ||
    buys < FILTERS.MIN_BUYS
  ) {
    reasons.push(
      `Мало покупок: ${buys}, минимум ${FILTERS.MIN_BUYS}`,
    );
  }

  // 3. Проверяем количество покупателей.
  const buyers = getMetric(
    analytics,
    "unique_buyers",
  );

  if (
    buyers === null ||
    buyers < FILTERS.MIN_UNIQUE_BUYERS
  ) {
    reasons.push(
      `Мало покупателей: ${buyers}, минимум ${FILTERS.MIN_UNIQUE_BUYERS}`,
    );
  }

  const traders = getMetric(
    analytics,
    "unique_traders",
  );

  if (
    traders === null ||
    traders < FILTERS.MIN_UNIQUE_TRADERS
  ) {
    reasons.push(
      `Мало уникальных трейдеров: ${traders}`,
    );
  }

  // 4. Проверяем объём покупок.
  const buyVolume = getMetric(
    analytics,
    "buy_volume_sol",
  );

  const sellVolume = getMetric(
    analytics,
    "sell_volume_sol",
  );

  if (
    buyVolume === null ||
    buyVolume < FILTERS.MIN_BUY_VOLUME_SOL
  ) {
    reasons.push(
      `Малый объём покупок: ${buyVolume} SOL`,
    );
  }

  // 5. Проверяем соотношение покупок и продаж.
  if (
    buyVolume === null ||
    sellVolume === null ||
    buyVolume <= 0
  ) {
    reasons.push("Недостаточно данных Buy/Sell");
  } else {
    const ratio = buyVolume / Math.max(sellVolume, 0.000001);

    if (ratio < FILTERS.MIN_BUY_SELL_RATIO) {
      reasons.push(
        `Слабое Buy/Sell соотношение: ${ratio.toFixed(2)}`,
      );
    }
  }

  // 6. Проверяем чистый приток SOL.
  const netFlow = getMetric(
    analytics,
    "net_flow_sol",
  );

  if (netFlow === null || netFlow <= 0) {
    reasons.push(
      `Нет положительного net flow: ${netFlow}`,
    );
  }

  // 7. Проверяем концентрацию покупателей.
  const top5Share = getMetric(
    analytics,
    "top_5_buyers_share",
  );

  if (
    top5Share === null ||
    top5Share > FILTERS.MAX_TOP_5_BUYERS_SHARE
  ) {
    reasons.push(
      `Высокая концентрация топ-5 покупателей: ${
        top5Share === null
          ? "нет данных"
          : (top5Share * 100).toFixed(1) + "%"
      }`,
    );
  }

  // 8. Проверяем крупные продажи.
  const largeSellShare = getMetric(
    analytics,
    "large_sell_volume_share",
  );

  if (
    largeSellShare === null ||
    largeSellShare >
      FILTERS.MAX_LARGE_SELL_VOLUME_SHARE
  ) {
    reasons.push(
      `Высокая доля крупных продаж: ${
        largeSellShare === null
          ? "нет данных"
          : (largeSellShare * 100).toFixed(1) + "%"
      }`,
    );
  }

  // 9. Проверяем быстрых продавцов.
  const fastSellers = getMetric(
    analytics,
    "fast_sellers_count",
  );

  if (
    fastSellers === null ||
    buyers === null ||
    fastSellers / Math.max(buyers, 1) >
      FILTERS.MAX_FAST_SELLERS_SHARE
  ) {
    reasons.push(
      `Слишком много быстрых продавцов: ${fastSellers}`,
    );
  }

  // 10. Проверяем покупателей, которые начали продавать.
  const turnedSellers = getMetric(
    analytics,
    "buyers_turned_sellers",
  );

  if (
    turnedSellers === null ||
    buyers === null ||
    turnedSellers / Math.max(buyers, 1) >
      FILTERS.MAX_BUYERS_TURNED_SELLERS_SHARE
  ) {
    reasons.push(
      `Много покупателей перешли к продажам: ${turnedSellers}`,
    );
  }

  // 11. Проверяем просадку цены.
  // Если свечей недостаточно, этот фильтр не применяется.
  if (
    maxDrawdown !== null &&
    maxDrawdown <= FILTERS.MAX_DRAWDOWN_PERCENT
  ) {
    reasons.push(
      `Сильная просадка: ${maxDrawdown.toFixed(2)}%`,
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

      const result = passesStrategy(
        analytics,
        maxDrawdown,
      );

      if (result.passed) {
        markTokenChecked.run(
          checkedAt,
          token.mint,
        );

        passedCount++;

        console.log(
          `✅ STRATEGY PASS: ${token.symbol ?? token.mint}`,
        );
      } else {
        deleteToken.run(token.mint);

        deletedCount++;

        // console.log(
        //   `⛔ STRATEGY REJECT: ${token.symbol ?? token.mint}`,
        // );

        // for (const reason of result.reasons) {
        //   console.log(`   - ${reason}`);
        // }
      }
    } catch (error) {
      errorCount++;

      console.error(
        `⚠️ Ошибка обработки ${token.mint}. Токен оставлен в базе:`,
        error instanceof Error
          ? error.message
          : error,
      );
    }
  }

  // console.log(
  //   `\n📊 STRATEGY: PASS ${passedCount} | REJECT ${deletedCount} | ERROR ${errorCount}`,
  // );
}
