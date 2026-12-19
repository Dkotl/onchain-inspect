import { NormalizedTrade } from "../actions/get_token_transactions.js";
import {
  STRATEGY_BUYER_SHARE_MAX,
  STRATEGY_BUYS_2_TO_5_MAX,
} from "../config.js";

export interface StrategyResult {
  passed: boolean;
  reason: string;
  largestBuyerShare: number;
  buysFrom2To5Seconds: number;
}

export function checkStrategy(
  trades: NormalizedTrade[],
  creationTime: number,
): StrategyResult {
  const buys = trades.filter((trade) => trade.type === "buy");

  const emptyResult = (
    reason: string,
    share = 0,
    count = 0,
  ): StrategyResult => ({
    passed: false,
    reason,
    largestBuyerShare: share,
    buysFrom2To5Seconds: count,
  });

  if (buys.length === 0) {
    return emptyResult("Нет покупок за первые 5 секунд");
  }

  const walletVolumes = new Map<string, number>();
  let totalSolVolume = 0;

  for (const trade of buys) {
    if (
      !trade.wallet ||
      trade.quoteCurrency !== "SOL" ||
      !Number.isFinite(trade.solAmount) ||
      trade.solAmount <= 0
    ) {
      return emptyResult("Недостаточно данных для расчёта SOL-объёма");
    }

    const seconds = trade.timestamp - creationTime;

    if (seconds < 0 || seconds >= 5) {
      continue;
    }

    totalSolVolume += trade.solAmount;

    walletVolumes.set(
      trade.wallet,
      (walletVolumes.get(trade.wallet) ?? 0) + trade.solAmount,
    );
  }

  if (totalSolVolume <= 0) {
    return emptyResult("Общий SOL-объём покупок равен нулю");
  }

  const largestWalletVolume = Math.max(...walletVolumes.values());
  const largestBuyerShare = (largestWalletVolume / totalSolVolume) * 100;

  const buysFrom2To5Seconds = buys.filter((trade) => {
    const seconds = trade.timestamp - creationTime;
    return seconds >= 2 && seconds < 5;
  }).length;

  if (largestBuyerShare > STRATEGY_BUYER_SHARE_MAX) {
    return emptyResult(
      `Крупнейший покупатель: ${largestBuyerShare.toFixed(2)}%`,
      largestBuyerShare,
      buysFrom2To5Seconds,
    );
  }

  if (buysFrom2To5Seconds > STRATEGY_BUYS_2_TO_5_MAX) {
    return emptyResult(
      `Покупок в интервале 2–5 секунд: ${buysFrom2To5Seconds}`,
      largestBuyerShare,
      buysFrom2To5Seconds,
    );
  }

  return {
    passed: true,
    reason: "Все проверки пройдены",
    largestBuyerShare,
    buysFrom2To5Seconds,
  };
}
