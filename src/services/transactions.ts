import "dotenv/config";

import { HELIUS_API_KEY } from "../config.js";
import { db } from "../database/db.js";
import type { NormalizedTrade } from "./analytics.js";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MAX_PAGES = 50;
const LAMPORTS_PER_SOL = 1_000_000_000;

const BUY_INSTRUCTIONS = [
  "buy",
  "buy_exact_sol_in",
  "buy_v2",
  "buy_exact_quote_in_v2",
];

const SELL_INSTRUCTIONS = ["sell", "sell_v2"];

interface ScanTransaction {
  signature: string;
  slot?: number;
  blockTime?: number;
  timestamp?: number;
  transaction?: {
    parsed?: {
      slot?: number;
      blockTime?: number;
      feePayer?: string;
      tokenTransfers?: Array<{
        mint?: string;
        decimals?: number;
      }>;
      summary?: {
        parsedData?: {
          kind?: string;
          in_amount?: string | number;
          actual_out_amount?: string | number;
          input_mint?: string;
          output_mint?: string;
        };
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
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
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: {
    amount?: string;
    decimals?: number;
    uiAmount?: number | null;
    uiAmountString?: string;
  };
}

const getTokenSignature = db.prepare(`
  SELECT signature
  FROM tokens
  WHERE mint = ?
`);

async function heliusScan(
  mint: string,
  startTime: number,
  endTime: number,
  paginationToken?: string,
): Promise<ScanResponse> {
  if (!HELIUS_API_KEY) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  const response = await fetch(
    `https://mainnet.helius-rpc.com/v1/parsed-events/scan?api-key=${HELIUS_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        address: mint,
        match: {
          programs: [{
            programId: PUMP_PROGRAM_ID,
            instructions: [...BUY_INSTRUCTIONS, ...SELL_INSTRUCTIONS],
          }],
        },
        time: { gte: startTime, lt: endTime },
        limit: 100,
        rawTransaction: "json",
        ...(paginationToken ? { paginationToken } : {}),
      }),
      signal: AbortSignal.timeout(60000),
    },
  );

  if (!response.ok) {
    throw new Error(`Helius HTTP ${response.status}: ${await response.text()}`);
  }

  return (await response.json()) as ScanResponse;
}

async function getCreationBlockTime(signature: string): Promise<number> {
  if (!HELIUS_API_KEY) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  const response = await fetch(
    `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: [
          signature,
          {
            encoding: "json",
            commitment: "confirmed",
            maxSupportedTransactionVersion: 1,
          },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    },
  );

  if (!response.ok) {
    throw new Error(`Helius HTTP ${response.status}`);
  }

  const json = (await response.json()) as {
    error?: { message?: string };
    result?: { blockTime?: number | null };
  };

  if (json.error) {
    throw new Error(json.error.message ?? "Helius RPC error");
  }
  if (json.result?.blockTime == null) {
    throw new Error("Не удалось получить blockTime создания");
  }

  return json.result.blockTime;
}

function asObject(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === "object"
    ? value as Record<string, any>
    : null;
}

function getParsed(transaction: ScanTransaction): Record<string, any> | null {
  const tx = asObject(transaction.transaction);
  return asObject(tx?.parsed) ?? asObject(transaction.parsed);
}

function getRawTransaction(transaction: ScanTransaction): Record<string, any> | null {
  const direct = asObject(transaction.rawTransaction);
  if (direct) return direct;

  const tx = asObject(transaction.transaction);
  return asObject(tx?.rawTransaction) ?? tx;
}

function getBlockTime(transaction: ScanTransaction): number | null {
  const parsed = getParsed(transaction);
  const value =
    transaction.blockTime ??
    transaction.timestamp ??
    parsed?.blockTime ??
    getRawTransaction(transaction)?.blockTime;

  return typeof value === "number" ? value : null;
}

function normalizeInstructionName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getTradeType(transaction: ScanTransaction): "buy" | "sell" {
  const parsed = getParsed(transaction);
  const kind = parsed?.summary?.parsedData?.kind?.toLowerCase();

  if (kind === "buy" || kind === "sell") return kind;

  const names: string[] = [];
  const raw = getRawTransaction(transaction);

  function walk(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const obj = asObject(value);
    if (!obj) return;

    for (const key of ["instructionName", "instruction_name", "name", "type"]) {
      if (typeof obj[key] === "string") names.push(obj[key].toLowerCase());
    }
    for (const child of Object.values(obj)) {
      if (child && typeof child === "object") walk(child);
    }
  }

  walk(transaction);
  if (raw) walk(raw);

  const normalized = names.map(normalizeInstructionName);
  if (normalized.some((name) =>
    ["sell", "sellv2"].includes(name) ||
    name.includes("sell")
  )) return "sell";

  if (normalized.some((name) =>
    ["buy", "buyv2", "buyexactsolin", "buyexactquoteinv2"].includes(name) ||
    name.includes("buy")
  )) return "buy";

  const logs = raw?.meta?.logMessages;
  if (Array.isArray(logs)) {
    const joined = logs.join(" ").toLowerCase();
    if (/instruction:\s*sell(?:v2)?\b/.test(joined)) return "sell";
    if (/instruction:\s*buy(?:v2|exactsolin|exactquoteinv2)?\b/.test(joined)) return "buy";
  }

  throw new Error("не удалось определить BUY/SELL по инструкции Pump.fun");
}

function getFeePayer(transaction: ScanTransaction): string | null {
  const parsed = getParsed(transaction);
  if (typeof parsed?.feePayer === "string") return parsed.feePayer;

  const raw = getRawTransaction(transaction);
  const keys = raw?.transaction?.message?.accountKeys;
  if (Array.isArray(keys) && keys.length > 0) {
    const first = keys[0];
    if (typeof first === "string") return first;
    if (typeof first?.pubkey === "string") return first.pubkey;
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

function getWalletTokenDelta(
  raw: Record<string, any> | null,
  mint: string,
  wallet: string,
): { delta: number; decimals: number } | null {
  if (!raw) return null;

  const before = getTokenBalances(raw, "preTokenBalances");
  const after = getTokenBalances(raw, "postTokenBalances");

  const amountFor = (balances: TokenBalance[]) => {
    const matching = balances.filter(
      (balance) => balance.mint === mint && balance.owner === wallet,
    );

    if (matching.length === 0) return { amount: 0, decimals: null as number | null };

    const decimals = matching[0].uiTokenAmount?.decimals;
    const amount = matching.reduce(
      (sum, balance) => sum + Number(balance.uiTokenAmount?.amount ?? 0),
      0,
    );

    return { amount, decimals: typeof decimals === "number" ? decimals : null };
  };

  const pre = amountFor(before);
  const post = amountFor(after);
  const decimals = post.decimals ?? pre.decimals;

  if (decimals === null) return null;

  return {
    delta: (post.amount - pre.amount) / Math.pow(10, decimals),
    decimals,
  };
}

function getQuoteTokenDelta(
  raw: Record<string, any> | null,
  quoteMint: string,
  wallet: string,
): number | null {
  if (!raw) return null;

  const amountFor = (balances: TokenBalance[]) =>
    balances
      .filter((balance) => balance.mint === quoteMint && balance.owner === wallet)
      .reduce(
        (sum, balance) => sum + Number(balance.uiTokenAmount?.amount ?? 0),
        0,
      );

  const pre = amountFor(getTokenBalances(raw, "preTokenBalances"));
  const post = amountFor(getTokenBalances(raw, "postTokenBalances"));

  // USDC имеет 6 decimals.
  return (post - pre) / 1_000_000;
}

function getSolDelta(
  raw: Record<string, any> | null,
  wallet: string,
): number | null {
  if (!raw) return null;

  const keys = raw.transaction?.message?.accountKeys;
  const pre = raw.meta?.preBalances;
  const post = raw.meta?.postBalances;

  if (!Array.isArray(keys) || !Array.isArray(pre) || !Array.isArray(post)) {
    return null;
  }

  const index = keys.findIndex((key: any) =>
    (typeof key === "string" ? key : key?.pubkey) === wallet
  );
  if (index < 0 || typeof pre[index] !== "number" || typeof post[index] !== "number") {
    return null;
  }

  const fee = Number(raw.meta?.fee ?? 0);
  // Возвращаем изменение SOL с компенсацией сетевой комиссии.
  return (post[index] - pre[index] + fee) / LAMPORTS_PER_SOL;
}

function getDecimals(
  transaction: ScanTransaction,
  mint: string,
  raw: Record<string, any> | null,
): number | null {
  const parsed = getParsed(transaction);
  const transfer = parsed?.tokenTransfers?.find((item: any) => item?.mint === mint);
  if (typeof transfer?.decimals === "number") return transfer.decimals;

  for (const field of ["preTokenBalances", "postTokenBalances"] as const) {
    const balance = getTokenBalances(raw, field).find((item) => item.mint === mint);
    if (typeof balance?.uiTokenAmount?.decimals === "number") {
      return balance.uiTokenAmount.decimals;
    }
  }
  return null;
}

function normalizeTrade(
  transaction: ScanTransaction,
  mint: string,
): NormalizedTrade {
  const type = getTradeType(transaction);
  const timestamp = getBlockTime(transaction);
  if (timestamp === null) throw new Error("нет blockTime");

  const parsed = getParsed(transaction);
  const parsedData = parsed?.summary?.parsedData;
  const raw = getRawTransaction(transaction);
  const wallet = getFeePayer(transaction);
  if (!wallet) throw new Error("нет feePayer");

  const decimals = getDecimals(transaction, mint, raw);
  if (decimals === null) throw new Error("не удалось определить decimals токена");

  let tokenAmount = 0;
  let solAmount = 0;
  let quoteAmount = 0;
  let quoteCurrency: NormalizedTrade["quoteCurrency"] = "UNKNOWN";

  // Приоритет — точные суммы из Parsed Events.
  if (parsedData) {
    const inputAmount = Number(parsedData.in_amount);
    const outputAmount = Number(parsedData.actual_out_amount);
    const inputMint = parsedData.input_mint;
    const outputMint = parsedData.output_mint;

    if (
      Number.isFinite(inputAmount) &&
      Number.isFinite(outputAmount) &&
      inputAmount >= 0 &&
      outputAmount >= 0
    ) {
      if (type === "buy" && outputMint === mint) {
        tokenAmount = outputAmount / Math.pow(10, decimals);

        if (inputMint === SOL_MINT) {
          solAmount = inputAmount / LAMPORTS_PER_SOL;
          quoteAmount = solAmount;
          quoteCurrency = "SOL";
        } else if (inputMint === USDC_MINT) {
          quoteAmount = inputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      } else if (type === "sell" && inputMint === mint) {
        tokenAmount = inputAmount / Math.pow(10, decimals);

        if (outputMint === SOL_MINT) {
          solAmount = outputAmount / LAMPORTS_PER_SOL;
          quoteAmount = solAmount;
          quoteCurrency = "SOL";
        } else if (outputMint === USDC_MINT) {
          quoteAmount = outputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      }
    }
  }

  // Fallback: изменения token balances и quote balances в raw-транзакции.
  if (tokenAmount <= 0 || quoteCurrency === "UNKNOWN") {
    const tokenDelta = getWalletTokenDelta(raw, mint, wallet);
    if (tokenDelta && Math.abs(tokenDelta.delta) > 0) {
      tokenAmount = Math.abs(tokenDelta.delta);
    }

    const usdcDelta = getQuoteTokenDelta(raw, USDC_MINT, wallet);
    if (usdcDelta !== null && Math.abs(usdcDelta) > 0) {
      const correctDirection =
        (type === "buy" && usdcDelta < 0) ||
        (type === "sell" && usdcDelta > 0);

      if (correctDirection) {
        quoteAmount = Math.abs(usdcDelta);
        quoteCurrency = "USDC";
        solAmount = 0;
      }
    }

    if (quoteCurrency === "UNKNOWN") {
      const solDelta = getSolDelta(raw, wallet);
      if (solDelta !== null && Math.abs(solDelta) > 0) {
        const correctDirection =
          (type === "buy" && solDelta < 0) ||
          (type === "sell" && solDelta > 0);

        if (correctDirection) {
          solAmount = Math.abs(solDelta);
          quoteAmount = solAmount;
          quoteCurrency = "SOL";
        }
      }
    }
  }

  if (!Number.isFinite(tokenAmount) || tokenAmount <= 0) {
    throw new Error("не удалось определить объём токенов");
  }

  if (!Number.isFinite(quoteAmount) || quoteAmount < 0) {
    throw new Error("некорректный quote amount");
  }

  // Если объём токенов известен, но quote-валюту определить не удалось,
  // сохраняем сделку с UNKNOWN. Она попадёт в счётчик неизвестных quote,
  // но не будет включена в объёмы SOL или USDC.
  return {
    type,
    signature: transaction.signature,
    wallet,
    timestamp,
    solAmount,
    quoteAmount,
    quoteCurrency,
    tokenAmount,
  };
}

export async function collectTokenTransactions(mint: string): Promise<{
  trades: NormalizedTrade[];
  creationTime: number;
}> {
  // console.log(`\n📚 Ищем покупки и продажи: ${mint}`);

  const token = getTokenSignature.get(mint) as
    { signature: string | null } | undefined;

  if (!token?.signature) {
    throw new Error("Не найдена signature создания токена");
  }

  const creationTime = await getCreationBlockTime(token.signature);
  const endTime = creationTime + 120;

  // console.log("Начало:", new Date(creationTime * 1000).toISOString());
  // console.log("Конец:", new Date(endTime * 1000).toISOString());

  const trades: NormalizedTrade[] = [];
  const seenSignatures = new Set<string>();
  let paginationToken: string | undefined;
  let pageNumber = 0;
  let received = 0;
  let skipped = 0;
  const skipReasons = new Map<string, number>();
  let scanStoppedOn: string | undefined;

  do {
    pageNumber++;
    if (pageNumber > MAX_PAGES) {
      throw new Error("Превышен лимит страниц. История собрана не полностью.");
    }

    const page = await heliusScan(mint, creationTime, endTime, paginationToken);
    const transactions = page.data ?? [];
    received += transactions.length;
    scanStoppedOn = page.scan?.stoppedOn ?? scanStoppedOn;

    for (const transaction of transactions) {
      if (!transaction.signature || seenSignatures.has(transaction.signature)) continue;

      const blockTime = getBlockTime(transaction);
      if (blockTime === null) {
        skipped++;
        skipReasons.set("нет blockTime", (skipReasons.get("нет blockTime") ?? 0) + 1);
        seenSignatures.add(transaction.signature);
        continue;
      }

      if (blockTime < creationTime || blockTime >= endTime) continue;

      try {
        const trade = normalizeTrade(transaction, mint);
        trades.push(trade);
        seenSignatures.add(transaction.signature);
      } catch (error) {
        skipped++;
        seenSignatures.add(transaction.signature);
        const reason = error instanceof Error ? error.message : String(error);
        skipReasons.set(reason, (skipReasons.get(reason) ?? 0) + 1);
        // console.warn(`⚠️ Пропущена ${transaction.signature}: ${reason}`);
      }
    }

    // console.log(`Страница ${pageNumber}: получено ${transactions.length} операций`);
    paginationToken = page.paginationToken;

    if (!paginationToken && page.scan?.stoppedOn === "budget") {
      throw new Error(
        "Helius достиг лимита сканирования. История может быть неполной.",
      );
    }
  } while (paginationToken);

  const buys = trades.filter((trade) => trade.type === "buy");
  const sells = trades.filter((trade) => trade.type === "sell");
  const solTrades = trades.filter((trade) => trade.quoteCurrency === "SOL");
  const usdcTrades = trades.filter((trade) => trade.quoteCurrency === "USDC");

  // console.log("✅ Сбор завершён");
  // console.log(`Получено операций: ${received}`);
  // console.log(`Нормализовано сделок: ${trades.length}`);
  // console.log(`Пропущено операций: ${skipped}`);
  // console.log(`BUY: ${buys.length}; SELL: ${sells.length}`);
  // console.log(`Сделок за SOL: ${solTrades.length}; за USDC: ${usdcTrades.length}`);

  if (skipReasons.size > 0) {
    // console.log("Причины пропусков:");
    for (const [reason, count] of skipReasons) {
      // console.log(`  ${reason}: ${count}`);
    }
  }

  if (scanStoppedOn) {
    // console.log(`Helius scan stoppedOn: ${scanStoppedOn}`);
  }

  return { trades, creationTime };
}
