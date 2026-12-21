
import {
  BUY_COUNT_WINDOW_END_SEC,
  BUY_COUNT_WINDOW_START_SEC,
  CONCENTRATION_WINDOW_SEC,
  STRATEGY_BUYER_SHARE_MAX,
  STRATEGY_BUYS_WINDOW_MAX,
} from "../config/config.js";

import { NormalizedTrade } from "../lib/types.js";

export interface StrategyResult {
  passed: boolean;
  reason: string;
  largestBuyerShare: number;
  buysFromWindow: number;
}

export function checkStrategy(
  trades: NormalizedTrade[],
  creationTime: number,
): StrategyResult {
  const emptyResult = (
    reason: string,
    share = 0,
    count = 0,
  ): StrategyResult => ({
    passed: false,
    reason,
    largestBuyerShare: share,
    buysFromWindow: count,
  });

  // Учитываем только покупки.
  const buys = trades.filter(
    (trade) => trade.type === "buy",
  );

  // Покупки в окне концентрации [0, 10).
  const concentrationBuys = buys.filter((trade) => {
    const seconds = trade.timestamp - creationTime;

    return (
      seconds >= 0 &&
      seconds < CONCENTRATION_WINDOW_SEC
    );
  });

  // Покупки в окне подсчёта [0, 7).
  const countWindowBuys = buys.filter((trade) => {
    const seconds = trade.timestamp - creationTime;

    return (
      seconds >= BUY_COUNT_WINDOW_START_SEC &&
      seconds < BUY_COUNT_WINDOW_END_SEC
    );
  });

  const buysFromWindow = countWindowBuys.length;

  if (concentrationBuys.length === 0) {
    return emptyResult(
      `Нет покупок за первые ${CONCENTRATION_WINDOW_SEC} секунд`,
      0,
      buysFromWindow,
    );
  }

  // Проверяем корректность данных только в окне концентрации.
  const walletVolumes = new Map<string, number>();

  let totalSolVolume = 0;

  for (const trade of concentrationBuys) {
    if (
      !trade.wallet ||
      trade.quoteCurrency !== "SOL" ||
      !Number.isFinite(trade.solAmount) ||
      trade.solAmount <= 0
    ) {
      return emptyResult(
        "Недостаточно данных для расчёта SOL-объёма",
        0,
        buysFromWindow,
      );
    }

    totalSolVolume += trade.solAmount;

    walletVolumes.set(
      trade.wallet,
      (walletVolumes.get(trade.wallet) ?? 0) + trade.solAmount,
    );
  }

  if (totalSolVolume <= 0 || walletVolumes.size === 0) {
    return emptyResult(
      "Общий SOL-объём покупок равен нулю",
      0,
      buysFromWindow,
    );
  }

  // Находим крупнейший объём одного кошелька.
  const largestWalletVolume = Math.max(
    ...walletVolumes.values(),
  );

  const largestBuyerShare =
    (largestWalletVolume / totalSolVolume) * 100;

  // Проверка концентрации.
  if (largestBuyerShare > STRATEGY_BUYER_SHARE_MAX) {
    return emptyResult(
      `Крупнейший покупатель: ${largestBuyerShare.toFixed(2)}% (максимум ${STRATEGY_BUYER_SHARE_MAX}%)`,
      largestBuyerShare,
      buysFromWindow,
    );
  }

  // Проверка количества покупок.
  if (buysFromWindow > STRATEGY_BUYS_WINDOW_MAX) {
    return emptyResult(
      `Покупок в интервале ${BUY_COUNT_WINDOW_START_SEC}–${BUY_COUNT_WINDOW_END_SEC} секунд: ${buysFromWindow} (максимум ${STRATEGY_BUYS_WINDOW_MAX})`,
      largestBuyerShare,
      buysFromWindow,
    );
  }

  return {
    passed: true,
    reason: "Все проверки пройдены",
    largestBuyerShare,
    buysFromWindow,
  };
}
