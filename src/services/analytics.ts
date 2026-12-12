// Нормализованная сделка.
// Сюда попадают только покупки и продажи Pump.fun.
export interface NormalizedTrade {
  type: "buy" | "sell";
  signature: string;
  wallet: string;
  timestamp: number;

  // Объём в SOL. Для сделок за USDC — 0.
  solAmount: number;

  // Объём quote-валюты в её обычных единицах.
  quoteAmount: number;
  quoteCurrency: "SOL" | "USDC" | "UNKNOWN";

  // Количество токенов с учётом decimals.
  tokenAmount: number;
}

interface ActivityInterval {
  fromSecond: number;
  toSecond: number;
  buys: number;
  sells: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  buyVolumeUsdc: number;
  sellVolumeUsdc: number;
  uniqueBuyers: number;
  uniqueSellers: number;
}

export interface TokenAnalytics {
  version: 2;
  calculatedAt: string;
  windowSeconds: number;

  total_transactions: number;
  total_buys: number;
  total_sells: number;

  // Объёмы в SOL. USDC сюда не включается.
  buy_volume_sol: number;
  sell_volume_sol: number;
  net_flow_sol: number;
  total_volume_sol: number;
  avg_buy_sol: number;
  avg_sell_sol: number;

  // Отдельные объёмы в USDC.
  buy_volume_usdc: number;
  sell_volume_usdc: number;
  total_volume_usdc: number;

  // Количество сделок, для которых quote-валюта неизвестна.
  unknown_quote_transactions: number;

  unique_buyers: number;
  unique_sellers: number;
  unique_traders: number;
  repeat_buyers: number;
  buyers_turned_sellers: number;
  top_5_buyers_share: number;

  max_buy_sol: number;
  max_sell_sol: number;
  large_buy_volume_share: number;
  large_sell_volume_share: number;

  time_to_first_buy: number | null;
  time_to_first_sell: number | null;
  peak_buy_interval: string | null;
  activity_decay: number | null;

  fast_sellers_count: number;
  round_trip_wallets: number;

  activity_intervals: ActivityInterval[];
}

const LARGE_TRADE_THRESHOLD_SOL = 1;
const FAST_SELL_SECONDS = 30;
const WINDOW_SECONDS = 120;

function safeDivide(a: number, b: number): number {
  return b === 0 ? 0 : a / b;
}

function round(value: number, decimals = 8): number {
  return Number(value.toFixed(decimals));
}

export function calculateTokenAnalytics(
  trades: NormalizedTrade[],
  creationTime: number,
): TokenAnalytics {
  const sortedTrades = [...trades].sort((a, b) => a.timestamp - b.timestamp);
  const uniqueTrades = Array.from(
    new Map(sortedTrades.map((trade) => [trade.signature, trade])).values(),
  );

  const buys = uniqueTrades.filter((trade) => trade.type === "buy");
  const sells = uniqueTrades.filter((trade) => trade.type === "sell");

  const solBuys = buys.filter((trade) => trade.quoteCurrency === "SOL");
  const solSells = sells.filter((trade) => trade.quoteCurrency === "SOL");
  const usdcBuys = buys.filter((trade) => trade.quoteCurrency === "USDC");
  const usdcSells = sells.filter((trade) => trade.quoteCurrency === "USDC");

  const buyVolume = solBuys.reduce((sum, trade) => sum + trade.solAmount, 0);
  const sellVolume = solSells.reduce((sum, trade) => sum + trade.solAmount, 0);
  const buyVolumeUsdc = usdcBuys.reduce((sum, trade) => sum + trade.quoteAmount, 0);
  const sellVolumeUsdc = usdcSells.reduce((sum, trade) => sum + trade.quoteAmount, 0);

  const walletBuyVolume = new Map<string, number>();
  for (const trade of solBuys) {
    walletBuyVolume.set(
      trade.wallet,
      (walletBuyVolume.get(trade.wallet) ?? 0) + trade.solAmount,
    );
  }

  const buyerWallets = new Set(buys.map((trade) => trade.wallet));
  const sellerWallets = new Set(sells.map((trade) => trade.wallet));
  const allWallets = new Set([...buyerWallets, ...sellerWallets]);

  const buysPerWallet = new Map<string, number>();
  for (const trade of buys) {
    buysPerWallet.set(trade.wallet, (buysPerWallet.get(trade.wallet) ?? 0) + 1);
  }

  const repeatBuyers = [...buysPerWallet.values()].filter((count) => count > 1).length;
  const buyersTurnedSellers = [...buyerWallets].filter(
    (wallet) => sellerWallets.has(wallet),
  ).length;

  const top5BuyerVolume = [...walletBuyVolume.values()]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((sum, volume) => sum + volume, 0);

  const top5BuyersShare = safeDivide(top5BuyerVolume, buyVolume);

  const maxBuy = Math.max(0, ...solBuys.map((trade) => trade.solAmount));
  const maxSell = Math.max(0, ...solSells.map((trade) => trade.solAmount));

  const largeBuyVolume = solBuys
    .filter((trade) => trade.solAmount >= LARGE_TRADE_THRESHOLD_SOL)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const largeSellVolume = solSells
    .filter((trade) => trade.solAmount >= LARGE_TRADE_THRESHOLD_SOL)
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const timeToFirstBuy =
    buys.length > 0 ? Math.max(0, buys[0].timestamp - creationTime) : null;
  const timeToFirstSell =
    sells.length > 0 ? Math.max(0, sells[0].timestamp - creationTime) : null;

  const activityIntervals: ActivityInterval[] = [];
  for (let second = 0; second < WINDOW_SECONDS; second += 10) {
    const intervalTrades = uniqueTrades.filter((trade) => {
      const offset = trade.timestamp - creationTime;
      return offset >= second && offset < second + 10;
    });

    const intervalBuys = intervalTrades.filter((trade) => trade.type === "buy");
    const intervalSells = intervalTrades.filter((trade) => trade.type === "sell");

    activityIntervals.push({
      fromSecond: second,
      toSecond: second + 10,
      buys: intervalBuys.length,
      sells: intervalSells.length,
      buyVolumeSol: round(
        intervalBuys
          .filter((trade) => trade.quoteCurrency === "SOL")
          .reduce((sum, trade) => sum + trade.solAmount, 0),
      ),
      sellVolumeSol: round(
        intervalSells
          .filter((trade) => trade.quoteCurrency === "SOL")
          .reduce((sum, trade) => sum + trade.solAmount, 0),
      ),
      buyVolumeUsdc: round(
        intervalBuys
          .filter((trade) => trade.quoteCurrency === "USDC")
          .reduce((sum, trade) => sum + trade.quoteAmount, 0),
      ),
      sellVolumeUsdc: round(
        intervalSells
          .filter((trade) => trade.quoteCurrency === "USDC")
          .reduce((sum, trade) => sum + trade.quoteAmount, 0),
      ),
      uniqueBuyers: new Set(intervalBuys.map((trade) => trade.wallet)).size,
      uniqueSellers: new Set(intervalSells.map((trade) => trade.wallet)).size,
    });
  }

  const peakInterval = [...activityIntervals].sort((a, b) => b.buys - a.buys)[0];
  const peakBuyInterval =
    peakInterval && peakInterval.buys > 0
      ? `${peakInterval.fromSecond}-${peakInterval.toSecond}s`
      : null;

  // Сравниваем только SOL-объёмы, чтобы не складывать разные валюты.
  const first30Volume = uniqueTrades
    .filter(
      (trade) =>
        trade.timestamp - creationTime < 30 &&
        trade.quoteCurrency === "SOL",
    )
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const last30Volume = uniqueTrades
    .filter(
      (trade) =>
        trade.timestamp - creationTime >= 90 &&
        trade.quoteCurrency === "SOL",
    )
    .reduce((sum, trade) => sum + trade.solAmount, 0);

  const activityDecay =
    first30Volume > 0
      ? round(((first30Volume - last30Volume) / first30Volume) * 100, 2)
      : null;

  const firstBuyTime = new Map<string, number>();
  for (const trade of buys) {
    if (!firstBuyTime.has(trade.wallet)) {
      firstBuyTime.set(trade.wallet, trade.timestamp);
    }
  }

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

  return {
    version: 2,
    calculatedAt: new Date().toISOString(),
    windowSeconds: WINDOW_SECONDS,

    total_transactions: uniqueTrades.length,
    total_buys: buys.length,
    total_sells: sells.length,

    buy_volume_sol: round(buyVolume),
    sell_volume_sol: round(sellVolume),
    net_flow_sol: round(buyVolume - sellVolume),
    total_volume_sol: round(buyVolume + sellVolume),
    avg_buy_sol: round(safeDivide(buyVolume, solBuys.length)),
    avg_sell_sol: round(safeDivide(sellVolume, solSells.length)),

    buy_volume_usdc: round(buyVolumeUsdc),
    sell_volume_usdc: round(sellVolumeUsdc),
    total_volume_usdc: round(buyVolumeUsdc + sellVolumeUsdc),
    unknown_quote_transactions: uniqueTrades.filter(
      (trade) => trade.quoteCurrency === "UNKNOWN",
    ).length,

    unique_buyers: buyerWallets.size,
    unique_sellers: sellerWallets.size,
    unique_traders: allWallets.size,
    repeat_buyers: repeatBuyers,
    buyers_turned_sellers: buyersTurnedSellers,
    top_5_buyers_share: round(top5BuyersShare, 6),

    max_buy_sol: round(maxBuy),
    max_sell_sol: round(maxSell),
    large_buy_volume_share: round(safeDivide(largeBuyVolume, buyVolume), 6),
    large_sell_volume_share: round(safeDivide(largeSellVolume, sellVolume), 6),

    time_to_first_buy: timeToFirstBuy,
    time_to_first_sell: timeToFirstSell,
    peak_buy_interval: peakBuyInterval,
    activity_decay: activityDecay,

    fast_sellers_count: fastSellers.size,
    round_trip_wallets: buyersTurnedSellers,

    activity_intervals: activityIntervals,
  };
}
