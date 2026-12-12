// Нормализованная сделка.
// Сюда попадают только покупки и продажи Pump.fun.
export interface NormalizedTrade {
  type: "buy" | "sell";
  signature: string;
  wallet: string;
  timestamp: number;

  // Количество SOL в обычных единицах, не lamports.
  solAmount: number;

  // Количество токенов с учётом decimals.
  tokenAmount: number;
}

// Интервал активности: 10 секунд.
interface ActivityInterval {
  fromSecond: number;
  toSecond: number;
  buys: number;
  sells: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  uniqueBuyers: number;
  uniqueSellers: number;
}

// Результат аналитики, который будет сохранён в analytics_json.
export interface TokenAnalytics {
  version: 1;
  calculatedAt: string;
  windowSeconds: number;

  // 1. Общая статистика торговли.
  total_transactions: number;
  total_buys: number;
  total_sells: number;
  buy_volume_sol: number;
  sell_volume_sol: number;
  net_flow_sol: number;
  total_volume_sol: number;
  avg_buy_sol: number;
  avg_sell_sol: number;

  // 2. Статистика кошельков.
  unique_buyers: number;
  unique_sellers: number;
  unique_traders: number;
  repeat_buyers: number;
  buyers_turned_sellers: number;
  top_5_buyers_share: number;

  // 3. Размер сделок.
  max_buy_sol: number;
  max_sell_sol: number;
  large_buy_volume_share: number;
  large_sell_volume_share: number;

  // 4. Временная динамика.
  time_to_first_buy: number | null;
  time_to_first_sell: number | null;
  peak_buy_interval: string | null;
  activity_decay: number | null;

  // 5. Поведение участников.
  fast_sellers_count: number;
  round_trip_wallets: number;

  // Активность по 10-секундным интервалам.
  activity_intervals: ActivityInterval[];
}

// Порог крупной сделки: 1 SOL.
// BUY или SELL на сумму от этого значения считается крупной сделкой.
const LARGE_TRADE_THRESHOLD_SOL = 1;

// Если кошелёк продаёт в течение 30 секунд после первой покупки,
// считаем его быстрым продавцом.
const FAST_SELL_SECONDS = 30;

// Продолжительность анализируемого периода.
const WINDOW_SECONDS = 120;

// Защита от деления на ноль.
function safeDivide(a: number, b: number): number {
  return b === 0 ? 0 : a / b;
}

// Округление для удобного хранения и чтения JSON.
function round(value: number, decimals = 8): number {
  return Number(value.toFixed(decimals));
}

export function calculateTokenAnalytics(
  trades: NormalizedTrade[],
  creationTime: number,
): TokenAnalytics {
  // Сортируем сделки по времени.
  const sortedTrades = [...trades].sort(
    (a, b) => a.timestamp - b.timestamp,
  );

  // Убираем возможные дубликаты по signature.
  const uniqueTrades = Array.from(
    new Map(sortedTrades.map((trade) => [trade.signature, trade])).values(),
  );

  const buys = uniqueTrades.filter((trade) => trade.type === "buy");
  const sells = uniqueTrades.filter((trade) => trade.type === "sell");

  // Общие объёмы покупок и продаж в SOL.
  const buyVolume = buys.reduce((sum, trade) => sum + trade.solAmount, 0);
  const sellVolume = sells.reduce((sum, trade) => sum + trade.solAmount, 0);

  // Объёмы сделок по каждому кошельку.
  const walletBuyVolume = new Map<string, number>();

  for (const trade of buys) {
    walletBuyVolume.set(
      trade.wallet,
      (walletBuyVolume.get(trade.wallet) ?? 0) + trade.solAmount,
    );
  }

  // Уникальные покупатели и продавцы.
  const buyerWallets = new Set(buys.map((trade) => trade.wallet));
  const sellerWallets = new Set(sells.map((trade) => trade.wallet));

  // Все уникальные участники.
  const allWallets = new Set([
    ...buyerWallets,
    ...sellerWallets,
  ]);

  // Кошельки с несколькими покупками.
  const buysPerWallet = new Map<string, number>();

  for (const trade of buys) {
    buysPerWallet.set(
      trade.wallet,
      (buysPerWallet.get(trade.wallet) ?? 0) + 1,
    );
  }

  const repeatBuyers = [...buysPerWallet.values()].filter(
    (count) => count > 1,
  ).length;

  // Покупатели, которые также совершили продажу.
  const buyersTurnedSellers = [...buyerWallets].filter(
    (wallet) => sellerWallets.has(wallet),
  ).length;

  // Доля пяти крупнейших покупателей в общем объёме BUY.
  const top5BuyerVolume = [...walletBuyVolume.values()]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((sum, volume) => sum + volume, 0);

  const top5BuyersShare = safeDivide(top5BuyerVolume, buyVolume);

  // Самая крупная покупка и продажа.
  const maxBuy = Math.max(0, ...buys.map((trade) => trade.solAmount));
  const maxSell = Math.max(0, ...sells.map((trade) => trade.solAmount));

  // Доля крупных сделок в общем объёме BUY и SELL.
  const largeBuyVolume = buys
    .filter((trade) => trade.solAmount >= LARGE_TRADE_THRESHOLD_SOL)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const largeSellVolume = sells
    .filter((trade) => trade.solAmount >= LARGE_TRADE_THRESHOLD_SOL)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  // Время первой покупки и продажи относительно создания токена.
  const timeToFirstBuy =
    buys.length > 0
      ? Math.max(0, buys[0].timestamp - creationTime)
      : null;

  const timeToFirstSell =
    sells.length > 0
      ? Math.max(0, sells[0].timestamp - creationTime)
      : null;

  // Разбиваем 120 секунд на интервалы по 10 секунд.
  const activityIntervals: ActivityInterval[] = [];

  for (let second = 0; second < WINDOW_SECONDS; second += 10) {
    const intervalTrades = uniqueTrades.filter((trade) => {
      const offset = trade.timestamp - creationTime;

      return offset >= second && offset < second + 10;
    });

    const intervalBuys = intervalTrades.filter(
      (trade) => trade.type === "buy",
    );

    const intervalSells = intervalTrades.filter(
      (trade) => trade.type === "sell",
    );

    activityIntervals.push({
      fromSecond: second,
      toSecond: second + 10,
      buys: intervalBuys.length,
      sells: intervalSells.length,
      buyVolumeSol: round(
        intervalBuys.reduce((sum, trade) => sum + trade.solAmount, 0),
      ),
      sellVolumeSol: round(
        intervalSells.reduce((sum, trade) => sum + trade.solAmount, 0),
      ),
      uniqueBuyers: new Set(intervalBuys.map((trade) => trade.wallet)).size,
      uniqueSellers: new Set(intervalSells.map((trade) => trade.wallet)).size,
    });
  }

  // Интервал с максимальным количеством покупок.
  const peakInterval = [...activityIntervals].sort(
    (a, b) => b.buys - a.buys,
  )[0];

  const peakBuyInterval =
    peakInterval && peakInterval.buys > 0
      ? `${peakInterval.fromSecond}-${peakInterval.toSecond}s`
      : null;

  // Изменение объёма торгов: первые 30 секунд против последних 30 секунд.
  // Положительное значение означает снижение активности.
  const first30Volume = uniqueTrades
    .filter((trade) => trade.timestamp - creationTime < 30)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const last30Volume = uniqueTrades
    .filter((trade) => trade.timestamp - creationTime >= 90)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const activityDecay =
    first30Volume > 0
      ? round(((first30Volume - last30Volume) / first30Volume) * 100, 2)
      : null;

  // Для каждого кошелька запоминаем время первой покупки.
  const firstBuyTime = new Map<string, number>();

  for (const trade of buys) {
    if (!firstBuyTime.has(trade.wallet)) {
      firstBuyTime.set(trade.wallet, trade.timestamp);
    }
  }

  // Быстрые продавцы: продали в течение 30 секунд после первой покупки.
  const fastSellers = new Set<string>();

  for (const trade of sells) {
    const buyTime = firstBuyTime.get(trade.wallet);

    if (
      buyTime !== undefined &&
      trade.timestamp >= buyTime &&
      trade.timestamp - buyTime <= FAST_SELL_SECONDS
    ) {
      fastSellers.add(trade.wallet);
    }
  }

  // Round-trip: кошелёк успел и купить, и продать в пределах окна.
  const roundTripWallets = buyersTurnedSellers;

  return {
    version: 1,
    calculatedAt: new Date().toISOString(),
    windowSeconds: WINDOW_SECONDS,

    // Общая статистика.
    total_transactions: uniqueTrades.length,
    total_buys: buys.length,
    total_sells: sells.length,
    buy_volume_sol: round(buyVolume),
    sell_volume_sol: round(sellVolume),
    net_flow_sol: round(buyVolume - sellVolume),
    total_volume_sol: round(buyVolume + sellVolume),
    avg_buy_sol: round(safeDivide(buyVolume, buys.length)),
    avg_sell_sol: round(safeDivide(sellVolume, sells.length)),

    // Кошельки.
    unique_buyers: buyerWallets.size,
    unique_sellers: sellerWallets.size,
    unique_traders: allWallets.size,
    repeat_buyers: repeatBuyers,
    buyers_turned_sellers: buyersTurnedSellers,
    top_5_buyers_share: round(top5BuyersShare, 6),

    // Размер сделок.
    max_buy_sol: round(maxBuy),
    max_sell_sol: round(maxSell),
    large_buy_volume_share: round(
      safeDivide(largeBuyVolume, buyVolume),
      6,
    ),
    large_sell_volume_share: round(
      safeDivide(largeSellVolume, sellVolume),
      6,
    ),

    // Время.
    time_to_first_buy: timeToFirstBuy,
    time_to_first_sell: timeToFirstSell,
    peak_buy_interval: peakBuyInterval,
    activity_decay: activityDecay,

    // Поведение.
    fast_sellers_count: fastSellers.size,
    round_trip_wallets: roundTripWallets,

    // Детализация по 10-секундным интервалам.
    activity_intervals: activityIntervals,
  };
}
