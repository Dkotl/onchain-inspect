import { db } from "../database/db.js";
import { checkStrategy } from "./strategy.js";

interface TokenRow {
  mint: string;
  analytics_json: string | null;
}

const getUncheckedTokens = db.prepare(`
  SELECT mint, analytics_json
  FROM tokens
  WHERE security_status = 'passed'
    AND strategy_checked_at IS NULL
    AND analytics_json IS NOT NULL
`);

const markPassed = db.prepare(`
  UPDATE tokens
  SET strategy_checked_at = ?
  WHERE mint = ?
    AND strategy_checked_at IS NULL
`);

const rejectToken = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
    AND position_status IS NULL
`);

export function filterTokens(): void {
  const tokens = getUncheckedTokens.all() as TokenRow[];

  for (const token of tokens) {
    try {
      if (!token.analytics_json) {
        rejectToken.run(token.mint);
        continue;
      }

      const parsed = JSON.parse(token.analytics_json);

      if (
        !Array.isArray(parsed.trades) ||
        typeof parsed.creationTime !== "number"
      ) {
        rejectToken.run(token.mint);
        continue;
      }

      const result = checkStrategy(parsed.trades, parsed.creationTime);

      if (!result.passed) {
        console.log(`⛔ Токен отклонён ${token.mint}: ${result.reason}`);
        rejectToken.run(token.mint);
        continue;
      }

      markPassed.run(new Date().toISOString(), token.mint);

      console.log(
        `✅ Стратегия пройдена ${token.mint}: ` +
          `крупнейший покупатель ${result.largestBuyerShare.toFixed(2)}%, ` +
          `покупок 2–5с: ${result.buysFrom2To5Seconds}`,
      );
    } catch (error) {
      console.error(`Ошибка фильтрации ${token.mint}:`, error);
      rejectToken.run(token.mint);
    }
  }
}
