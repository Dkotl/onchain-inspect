
import "dotenv/config";

import { HELIUS_API_KEY } from "../config.js";
import { db } from "../database/db.js";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const HOUR_SECONDS = 60 * 60;
const MINUTE_SECONDS = 60;
const MAX_PAGES = 100;
const LAMPORTS_PER_SOL = 1_000_000_000;

const REQUEST_DELAY_MS = 1_000;

const BUY_INSTRUCTIONS = [
  "buy",
  "buy_exact_sol_in",
  "buy_v2",
  "buy_exact_quote_in_v2",
];

const SELL_INSTRUCTIONS = ["sell", "sell_v2"];

interface TokenRow {
  mint: string;
  signature: string | null;
  name: string | null;
  symbol: string | null;
  received_at: string;
}

interface ScanTransaction {
  signature: string;
  slot?: number;
  blockTime?: number;
  timestamp?: number;
  transaction?: {
    parsed?: Record<string, any>;
    rawTransaction?: unknown;
    [key: string]: unknown;
  };
  parsed?: Record<string, any>;
  rawTransaction?: unknown;
  [key: string]: unknown;
}

interface ScanResponse {
  data?: ScanTransaction[];
  paginationToken?: string;
  scan?: {
    stoppedOn?: string;
    scannedTransactions?: number;
    matchedTransactions?: number;
  };
}

interface TokenBalance {
  mint?: string;
  owner?: string;
  uiTokenAmount?: {
    amount?: string;
    decimals?: number;
  };
}

interface Trade {
  signature: string;
  timestamp: number;
  wallet: string;
  type: "buy" | "sell";
  quoteCurrency: "SOL" | "USDC";
  quoteAmount: number;
  tokenAmount: number;
  price: number;
}

interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buy_volume: number;
  sell_volume: number;
  buy_count: number;
  sell_count: number;
  unique_wallets: number;
}

const selectTokens = db.prepare(`
  SELECT mint, signature, name, symbol, received_at
  FROM tokens
  WHERE price_history_json IS NULL
  ORDER BY received_at ASC
`);

const updatePriceHistory = db.prepare(`
  UPDATE tokens
  SET price_history_json = ?
  WHERE mint = ?
`);

let lastRequestAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRequestSlot(): Promise<void> {
  const elapsed = Date.now() - lastRequestAt;

  if (elapsed < REQUEST_DELAY_MS) {
    await sleep(REQUEST_DELAY_MS - elapsed);
  }

  lastRequestAt = Date.now();
}

async function heliusScan(
  mint: string,
  startTime: number,
  endTime: number,
  paginationToken?: string,
): Promise<ScanResponse> {
  if (!HELIUS_API_KEY) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  await waitForRequestSlot();

  const response = await fetch(
    `https://mainnet.helius-rpc.com/v1/parsed-events/scan?api-key=${HELIUS_API_KEY}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        address: mint,
        match: {
          programs: [
            {
              programId: PUMP_PROGRAM_ID,
              instructions: [...BUY_INSTRUCTIONS, ...SELL_INSTRUCTIONS],
            },
          ],
        },
        time: {
          gte: startTime,
          lt: endTime,
        },
        limit: 100,
        rawTransaction: "json",
        ...(paginationToken ? { paginationToken } : {}),
      }),
      signal: AbortSignal.timeout(60000),
    },
  );

  if (!response.ok) {
    const message = await response.text();

    throw new Error(
      `Helius HTTP ${response.status}: ${message}`,
    );
  }

  return (await response.json()) as ScanResponse;
}

function asObject(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === "object"
    ? value as Record<string, any>
    : null;
}

function getParsed(
  transaction: ScanTransaction,
): Record<string, any> | null {
  const tx = asObject(transaction.transaction);

  return asObject(tx?.parsed) ?? asObject(transaction.parsed);
}

function getRaw(
  transaction: ScanTransaction,
): Record<string, any> | null {
  const direct = asObject(transaction.rawTransaction);

  if (direct) return direct;

  const tx = asObject(transaction.transaction);

  return asObject(tx?.rawTransaction) ?? tx;
}

function getTimestamp(
  transaction: ScanTransaction,
): number | null {
  const parsed = getParsed(transaction);
  const raw = getRaw(transaction);

  const value =
    transaction.blockTime ??
    transaction.timestamp ??
    parsed?.blockTime ??
    raw?.blockTime;

  return typeof value === "number" ? value : null;
}

function getWallet(
  transaction: ScanTransaction,
): string | null {
  const parsed = getParsed(transaction);

  if (typeof parsed?.feePayer === "string") {
    return parsed.feePayer;
  }

  const raw = getRaw(transaction);
  const keys = raw?.transaction?.message?.accountKeys;

  if (Array.isArray(keys) && keys.length > 0) {
    const first = keys[0];

    if (typeof first === "string") return first;

    if (typeof first?.pubkey === "string") {
      return first.pubkey;
    }
  }

  return null;
}

function getTradeType(
  transaction: ScanTransaction,
): "buy" | "sell" | null {
  const parsed = getParsed(transaction);
  const kind = parsed?.summary?.parsedData?.kind?.toLowerCase();

  if (kind === "buy" || kind === "sell") {
    return kind;
  }

  const raw = getRaw(transaction);
  const logs = raw?.meta?.logMessages;

  if (Array.isArray(logs)) {
    const joined = logs.join(" ").toLowerCase();

    if (/instruction:\s*sell(?:v2)?\b/.test(joined)) {
      return "sell";
    }

    if (
      /instruction:\s*buy(?:v2|exactsolin|exactquoteinv2)?\b/.test(joined)
    ) {
      return "buy";
    }
  }

  return null;
}

function getTokenBalances(
  raw: Record<string, any> | null,
  field: "preTokenBalances" | "postTokenBalances",
): TokenBalance[] {
  const balances = raw?.meta?.[field];

  return Array.isArray(balances) ? balances as TokenBalance[] : [];
}

function getDecimals(
  transaction: ScanTransaction,
  mint: string,
  raw: Record<string, any> | null,
): number | null {
  const parsed = getParsed(transaction);

  const transfer = parsed?.tokenTransfers?.find(
    (item: any) => item?.mint === mint,
  );

  if (typeof transfer?.decimals === "number") {
    return transfer.decimals;
  }

  for (const field of ["preTokenBalances", "postTokenBalances"] as const) {
    const balance = getTokenBalances(raw, field).find(
      (item) => item.mint === mint,
    );

    if (typeof balance?.uiTokenAmount?.decimals === "number") {
      return balance.uiTokenAmount.decimals;
    }
  }

  return null;
}

function getTokenDelta(
  raw: Record<string, any> | null,
  mint: string,
  wallet: string,
  decimals: number,
): number | null {
  if (!raw) return null;

  function amountFor(
    balances: TokenBalance[],
  ): number {
    return balances
      .filter(
        (balance) =>
          balance.mint === mint &&
          balance.owner === wallet,
      )
      .reduce(
        (sum, balance) =>
          sum + Number(balance.uiTokenAmount?.amount ?? 0),
        0,
      );
  }

  const before = amountFor(getTokenBalances(raw, "preTokenBalances"));
  const after = amountFor(getTokenBalances(raw, "postTokenBalances"));

  return (after - before) / Math.pow(10, decimals);
}

function getQuoteDelta(
  raw: Record<string, any> | null,
  mint: string,
  wallet: string,
  decimals: number,
): number | null {
  if (!raw) return null;

  function amountFor(
    balances: TokenBalance[],
  ): number {
    return balances
      .filter(
        (balance) =>
          balance.mint === mint &&
          balance.owner === wallet,
      )
      .reduce(
        (sum, balance) =>
          sum + Number(balance.uiTokenAmount?.amount ?? 0),
        0,
      );
  }

  const before = amountFor(getTokenBalances(raw, "preTokenBalances"));
  const after = amountFor(getTokenBalances(raw, "postTokenBalances"));

  return (after - before) / Math.pow(10, decimals);
}

function getSolDelta(
  raw: Record<string, any> | null,
  wallet: string,
): number | null {
  if (!raw) return null;

  const keys = raw.transaction?.message?.accountKeys;
  const pre = raw.meta?.preBalances;
  const post = raw.meta?.postBalances;

  if (
    !Array.isArray(keys) ||
    !Array.isArray(pre) ||
    !Array.isArray(post)
  ) {
    return null;
  }

  const index = keys.findIndex((key: any) =>
    (typeof key === "string" ? key : key?.pubkey) === wallet,
  );

  if (
    index < 0 ||
    typeof pre[index] !== "number" ||
    typeof post[index] !== "number"
  ) {
    return null;
  }

  const fee = Number(raw.meta?.fee ?? 0);

  return (
    post[index] - pre[index] + fee
  ) / LAMPORTS_PER_SOL;
}

function normalizeTrade(
  transaction: ScanTransaction,
  mint: string,
): Trade | null {
  const type = getTradeType(transaction);
  const timestamp = getTimestamp(transaction);
  const wallet = getWallet(transaction);

  if (!type || timestamp === null || !wallet) {
    return null;
  }

  const parsed = getParsed(transaction);
  const parsedData = parsed?.summary?.parsedData;
  const raw = getRaw(transaction);

  const decimals = getDecimals(transaction, mint, raw);

  if (decimals === null) return null;

  let tokenAmount = 0;
  let quoteAmount = 0;
  let quoteCurrency: "SOL" | "USDC" | null = null;

  if (parsedData) {
    const inputAmount = Number(parsedData.in_amount);
    const outputAmount = Number(parsedData.actual_out_amount);

    const inputMint = parsedData.input_mint;
    const outputMint = parsedData.output_mint;

    if (
      Number.isFinite(inputAmount) &&
      Number.isFinite(outputAmount) &&
      inputAmount > 0 &&
      outputAmount > 0
    ) {
      if (type === "buy" && outputMint === mint) {
        tokenAmount = outputAmount / Math.pow(10, decimals);

        if (inputMint === SOL_MINT) {
          quoteAmount = inputAmount / LAMPORTS_PER_SOL;
          quoteCurrency = "SOL";
        } else if (inputMint === USDC_MINT) {
          quoteAmount = inputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      }

      if (type === "sell" && inputMint === mint) {
        tokenAmount = inputAmount / Math.pow(10, decimals);

        if (outputMint === SOL_MINT) {
          quoteAmount = outputAmount / LAMPORTS_PER_SOL;
          quoteCurrency = "SOL";
        } else if (outputMint === USDC_MINT) {
          quoteAmount = outputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      }
    }
  }

  // Резервный расчёт по изменениям балансов кошелька.
  if (tokenAmount <= 0 || quoteCurrency === null) {
    const tokenDelta = getTokenDelta(raw, mint, wallet, decimals);

    if (tokenDelta !== null && Math.abs(tokenDelta) > 0) {
      tokenAmount = Math.abs(tokenDelta);
    }

    const usdcDelta = getQuoteDelta(
      raw,
      USDC_MINT,
      wallet,
      6,
    );

    if (usdcDelta !== null && Math.abs(usdcDelta) > 0) {
      const correctDirection =
        (type === "buy" && usdcDelta < 0) ||
        (type === "sell" && usdcDelta > 0);

      if (correctDirection) {
        quoteAmount = Math.abs(usdcDelta);
        quoteCurrency = "USDC";
      }
    }

    if (quoteCurrency === null) {
      const solDelta = getSolDelta(raw, wallet);

      if (solDelta !== null && Math.abs(solDelta) > 0) {
        const correctDirection =
          (type === "buy" && solDelta < 0) ||
          (type === "sell" && solDelta > 0);

        if (correctDirection) {
          quoteAmount = Math.abs(solDelta);
          quoteCurrency = "SOL";
        }
      }
    }
  }

  if (
    !Number.isFinite(tokenAmount) ||
    tokenAmount <= 0 ||
    !Number.isFinite(quoteAmount) ||
    quoteAmount <= 0 ||
    quoteCurrency === null
  ) {
    return null;
  }

  const price = quoteAmount / tokenAmount;

  if (!Number.isFinite(price) || price <= 0) {
    return null;
  }

  return {
    signature: transaction.signature,
    timestamp,
    wallet,
    type,
    quoteCurrency,
    quoteAmount,
    tokenAmount,
    price,
  };
}

function calculateCandles(trades: Trade[]): {
  SOL: Candle[];
  USDC: Candle[];
} {
  const result: {
    SOL: Candle[];
    USDC: Candle[];
  } = {
    SOL: [],
    USDC: [],
  };

  for (const currency of ["SOL", "USDC"] as const) {
    const currencyTrades = trades
      .filter((trade) => trade.quoteCurrency === currency)
      .sort((a, b) => a.timestamp - b.timestamp);

    const buckets = new Map<number, Trade[]>();

    for (const trade of currencyTrades) {
      const minute =
        Math.floor(trade.timestamp / MINUTE_SECONDS) *
        MINUTE_SECONDS;

      const bucket = buckets.get(minute) ?? [];
      bucket.push(trade);
      buckets.set(minute, bucket);
    }

    for (const [timestamp, items] of buckets) {
      const prices = items.map((item) => item.price);
      const wallets = new Set(items.map((item) => item.wallet));

      const buyTrades = items.filter((item) => item.type === "buy");
      const sellTrades = items.filter((item) => item.type === "sell");

      result[currency].push({
        timestamp,
        open: items[0].price,
        high: Math.max(...prices),
        low: Math.min(...prices),
        close: items[items.length - 1].price,
        volume: items.reduce((sum, item) => sum + item.quoteAmount, 0),
        buy_volume: buyTrades.reduce(
          (sum, item) => sum + item.quoteAmount,
          0,
        ),
        sell_volume: sellTrades.reduce(
          (sum, item) => sum + item.quoteAmount,
          0,
        ),
        buy_count: buyTrades.length,
        sell_count: sellTrades.length,
        unique_wallets: wallets.size,
      });
    }
  }

  return result;
}

function calculateSummary(
  trades: Trade[],
  candles: Candle[],
  currency: "SOL" | "USDC",
) {
  const selected = trades.filter(
    (trade) => trade.quoteCurrency === currency,
  );

  const buys = selected.filter((trade) => trade.type === "buy");
  const sells = selected.filter((trade) => trade.type === "sell");

  const wallets = new Set(selected.map((trade) => trade.wallet));
  const buyers = new Set(buys.map((trade) => trade.wallet));
  const sellers = new Set(sells.map((trade) => trade.wallet));

  const first = selected[0];
  const last = selected[selected.length - 1];

  const firstPrice = first?.price ?? null;
  const lastPrice = last?.price ?? null;

  const highestPrice = candles.length
    ? Math.max(...candles.map((candle) => candle.high))
    : null;

  const lowestPrice = candles.length
    ? Math.min(...candles.map((candle) => candle.low))
    : null;

  let maxDrawdownPercent = 0;
  let runningHigh = 0;

  for (const candle of candles) {
    runningHigh = Math.max(runningHigh, candle.high);

    const drawdown =
      runningHigh > 0
        ? ((candle.low - runningHigh) / runningHigh) * 100
        : 0;

    maxDrawdownPercent = Math.min(
      maxDrawdownPercent,
      drawdown,
    );
  }

  const totalBuyVolume = buys.reduce(
    (sum, trade) => sum + trade.quoteAmount,
    0,
  );

  const totalSellVolume = sells.reduce(
    (sum, trade) => sum + trade.quoteAmount,
    0,
  );

  return {
    quote_currency: currency,

    transaction_count: selected.length,
    buy_count: buys.length,
    sell_count: sells.length,

    unique_wallets: wallets.size,
    unique_buyers: buyers.size,
    unique_sellers: sellers.size,

    buy_volume: totalBuyVolume,
    sell_volume: totalSellVolume,
    net_volume: totalBuyVolume - totalSellVolume,
    total_volume: totalBuyVolume + totalSellVolume,

    first_price: firstPrice,
    last_price: lastPrice,
    highest_price: highestPrice,
    lowest_price: lowestPrice,

    price_change_percent:
      firstPrice !== null && lastPrice !== null && firstPrice > 0
        ? ((lastPrice - firstPrice) / firstPrice) * 100
        : null,

    max_drawdown_percent: maxDrawdownPercent,

    first_trade_at: first?.timestamp ?? null,
    last_trade_at: last?.timestamp ?? null,

    candle_count: candles.length,
  };
}

async function processToken(token: TokenRow): Promise<void> {
  // console.log(`\n📊 ${token.symbol ?? token.mint} (${token.mint})`);

  const startTime = Math.floor(
    new Date(token.received_at).getTime() / 1000,
  );

  if (!Number.isFinite(startTime)) {
    throw new Error(`Некорректный received_at: ${token.received_at}`);
  }

  const endTime = startTime + HOUR_SECONDS;

  // console.log(
  //   `Начало: ${new Date(startTime * 1000).toISOString()}`,
  // );
  // console.log(
  //   `Конец: ${new Date(endTime * 1000).toISOString()}`,
  // );

  const trades: Trade[] = [];
  const seenSignatures = new Set<string>();

  let paginationToken: string | undefined;
  let pageNumber = 0;
  let received = 0;
  let skipped = 0;
  let scanStoppedOn: string | undefined;

  do {
    pageNumber++;

    if (pageNumber > MAX_PAGES) {
      throw new Error(
        "Превышен лимит страниц. История собрана не полностью.",
      );
    }

    const page = await heliusScan(
      token.mint,
      startTime,
      endTime,
      paginationToken,
    );

    const transactions = page.data ?? [];

    received += transactions.length;
    scanStoppedOn = page.scan?.stoppedOn ?? scanStoppedOn;

    for (const transaction of transactions) {
      if (
        !transaction.signature ||
        seenSignatures.has(transaction.signature)
      ) {
        continue;
      }

      seenSignatures.add(transaction.signature);

      const timestamp = getTimestamp(transaction);

      if (
        timestamp === null ||
        timestamp < startTime ||
        timestamp >= endTime
      ) {
        skipped++;
        continue;
      }

      const trade = normalizeTrade(transaction, token.mint);

      if (!trade) {
        skipped++;
        continue;
      }

      trades.push(trade);
    }

    // console.log(
    //   `Страница ${pageNumber}: получено ${transactions.length} операций`,
    // );

    paginationToken = page.paginationToken;

    if (
      !paginationToken &&
      page.scan?.stoppedOn === "budget"
    ) {
      throw new Error(
        "Helius достиг лимита сканирования. История может быть неполной.",
      );
    }
  } while (paginationToken);

  trades.sort((a, b) => a.timestamp - b.timestamp);

  const candles = calculateCandles(trades);

  const solSummary = calculateSummary(
    trades,
    candles.SOL,
    "SOL",
  );

  const usdcSummary = calculateSummary(
    trades,
    candles.USDC,
    "USDC",
  );

  const buys = trades.filter((trade) => trade.type === "buy");
  const sells = trades.filter((trade) => trade.type === "sell");

  const history = {
    version: 3,
    source: "helius_pump_fun",

    period_seconds: HOUR_SECONDS,
    interval_seconds: MINUTE_SECONDS,

    mint: token.mint,
    name: token.name,
    symbol: token.symbol,

    start_time: startTime,
    end_time: endTime,
    received_at: token.received_at,

    collection: {
      status: "completed",
      received_transactions: received,
      normalized_trades: trades.length,
      skipped_transactions: skipped,
      pages: pageNumber,
      stopped_on: scanStoppedOn ?? null,
    },

    totals: {
      transactions: trades.length,
      buys: buys.length,
      sells: sells.length,
      unique_wallets: new Set(
        trades.map((trade) => trade.wallet),
      ).size,
    },

    SOL: {
      summary: solSummary,
      candles: candles.SOL,
    },

    USDC: {
      summary: usdcSummary,
      candles: candles.USDC,
    },
  };

  updatePriceHistory.run(
    JSON.stringify(history),
    token.mint,
  );

  // console.log("✅ История сохранена");
  // console.log(`Получено операций: ${received}`);
  // console.log(`Нормализовано сделок: ${trades.length}`);
  // console.log(`Пропущено операций: ${skipped}`);
  // console.log(`BUY: ${buys.length}; SELL: ${sells.length}`);
  // console.log(`Свечей SOL: ${candles.SOL.length}`);
  // console.log(`Свечей USDC: ${candles.USDC.length}`);
}

async function main(): Promise<void> {
  if (!HELIUS_API_KEY) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  const tokens = selectTokens.all() as TokenRow[];

  console.log(`\nНайдено токенов без ценовой истории: ${tokens.length}`);

  let saved = 0;
  let errors = 0;

  for (const token of tokens) {
    try {
      await processToken(token);
      saved++;
    } catch (error) {
      errors++;

      console.error(
        `❌ Ошибка ${token.symbol ?? token.mint}:`,
        error instanceof Error ? error.message : error,
      );

      // Не прерываем всю очередь из-за одной ошибки.
      // Токен останется без истории и попадёт в следующий запуск.
      if (
        error instanceof Error &&
        /HTTP 429/.test(error.message)
      ) {
        console.error(
          "Helius вернул 429. Останавливаем обработку очереди.",
        );
        break;
      }
    }
  }

  // console.log("\n========== ИТОГ ==========");
  // console.log(`Сохранено: ${saved}`);
  // console.log(`Ошибок: ${errors}`);
  // console.log("==========================");
}

main().catch((error) => {
  console.error("Критическая ошибка:", error);
  process.exitCode = 1;
});
