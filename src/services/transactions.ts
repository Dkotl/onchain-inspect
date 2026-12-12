import "dotenv/config";

import { HELIUS_API_KEY } from "../config.js";
import { db } from "../database/db.js";
import type { NormalizedTrade } from "./analytics.js";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

// SOL в формате SPL-токена.
const SOL_MINT = "So11111111111111111111111111111111111111112";

// Максимальное количество страниц Helius Scan.
const MAX_PAGES = 50;

// Инструкции покупок Pump.fun.
const BUY_INSTRUCTIONS = [
  "buy",
  "buy_exact_sol_in",
  "buy_v2",
  "buy_exact_quote_in_v2",
];

// Инструкции продаж Pump.fun.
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
          in_amount?: string;
          actual_out_amount?: string;
          input_mint?: string;
          output_mint?: string;
        };
      };
      [key: string]: unknown;
    };
  };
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

// Получаем signature транзакции создания токена.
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

        // Временное окно: от создания токена до +120 секунд.
        time: {
          gte: startTime,
          lt: endTime,
        },

        // Helius возвращает максимум 100 результатов на страницу.
        limit: 100,
        rawTransaction: "json",

        ...(paginationToken ? { paginationToken } : {}),
      }),
      signal: AbortSignal.timeout(60000),
    },
  );

  if (!response.ok) {
    const message = await response.text();
    throw new Error(`Helius HTTP ${response.status}: ${message}`);
  }

  return (await response.json()) as ScanResponse;
}

// Получаем время создания токена по его первой транзакции.
async function getCreationBlockTime(signature: string): Promise<number> {
  if (!HELIUS_API_KEY) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  const response = await fetch(
    `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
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

  const json = (await response.json()) as any;

  if (json.error) {
    throw new Error(json.error.message ?? "Helius RPC error");
  }

  if (json.result?.blockTime == null) {
    throw new Error("Не удалось получить blockTime создания");
  }

  return json.result.blockTime;
}

// Извлекаем распарсенную часть транзакции.
function getParsed(transaction: ScanTransaction) {
  return transaction.transaction?.parsed ?? (transaction as any).parsed ?? null;
}

// Получаем blockTime из доступных полей ответа Helius.
function getBlockTime(transaction: ScanTransaction): number | null {
  const parsed = getParsed(transaction);

  const value =
    transaction.blockTime ?? transaction.timestamp ?? parsed?.blockTime;

  return typeof value === "number" ? value : null;
}

// Определяем тип сделки по данным Helius.
function getTradeType(transaction: ScanTransaction): "buy" | "sell" {
  const parsed = getParsed(transaction);
  const kind = parsed?.summary?.parsedData?.kind;

  if (kind === "buy" || kind === "sell") {
    return kind;
  }

  // Запасной вариант: ищем название инструкции в ответе.
  const names: string[] = [];

  function walk(value: unknown) {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    if (!value || typeof value !== "object") return;

    const obj = value as Record<string, unknown>;

    for (const key of ["instructionName", "instruction_name", "name"]) {
      if (typeof obj[key] === "string") {
        names.push((obj[key] as string).toLowerCase());
      }
    }

    for (const child of Object.values(obj)) {
      if (typeof child === "object" && child !== null) {
        walk(child);
      }
    }
  }

  walk(transaction);

  if (names.some((name) => SELL_INSTRUCTIONS.includes(name))) {
    return "sell";
  }

  if (names.some((name) => BUY_INSTRUCTIONS.includes(name))) {
    return "buy";
  }

  throw new Error(`Не удалось определить тип сделки: ${transaction.signature}`);
}

// Преобразуем одну транзакцию Helius в компактную сделку.
function normalizeTrade(
  transaction: ScanTransaction,
  mint: string,
): NormalizedTrade {
  const parsed = getParsed(transaction);

  if (!parsed) {
    throw new Error(`Нет parsed-данных транзакции ${transaction.signature}`);
  }

  const parsedData = parsed.summary?.parsedData;

  if (!parsedData) {
    throw new Error(`Нет parsedData транзакции ${transaction.signature}`);
  }

  const type = getTradeType(transaction);

  // Время сделки в Unix seconds.
  const timestamp = getBlockTime(transaction);

  if (timestamp == null) {
    throw new Error(`Нет blockTime транзакции ${transaction.signature}`);
  }

  // Для аналитики используем feePayer как идентификатор кошелька.
  const wallet = parsed.feePayer;

  if (typeof wallet !== "string" || !wallet) {
    throw new Error(`Нет feePayer транзакции ${transaction.signature}`);
  }

  // Определяем количество знаков после запятой токена.
  const tokenTransfer = parsed.tokenTransfers?.find(
    //@ts-ignore
    (transfer) => transfer.mint === mint,
  );

  const decimals = tokenTransfer?.decimals;

  if (typeof decimals !== "number") {
    throw new Error(
      `Не удалось определить decimals токена в ${transaction.signature}`,
    );
  }

  const inputAmount = Number(parsedData.in_amount);
  const outputAmount = Number(parsedData.actual_out_amount);

  if (
    !Number.isFinite(inputAmount) ||
    !Number.isFinite(outputAmount) ||
    inputAmount < 0 ||
    outputAmount < 0
  ) {
    throw new Error(`Некорректные суммы сделки ${transaction.signature}`);
  }

  let solAmount: number;
  let tokenAmount: number;

  if (type === "buy") {
    // BUY: пользователь отдаёт SOL и получает токены.
    if (parsedData.input_mint !== SOL_MINT || parsedData.output_mint !== mint) {
      throw new Error(`Несовпадение mint при BUY: ${transaction.signature}`);
    }

    solAmount = inputAmount / 1_000_000_000;
    tokenAmount = outputAmount / Math.pow(10, decimals);
  } else {
    // SELL: пользователь отдаёт токены и получает SOL.
    if (parsedData.input_mint !== mint || parsedData.output_mint !== SOL_MINT) {
      throw new Error(`Несовпадение mint при SELL: ${transaction.signature}`);
    }

    tokenAmount = inputAmount / Math.pow(10, decimals);
    solAmount = outputAmount / 1_000_000_000;
  }

  return {
    type,
    signature: transaction.signature,
    wallet,
    timestamp,
    solAmount,
    tokenAmount,
  };
}

// Собираем сделки за первые две минуты.
// Сырые ответы Helius остаются только в оперативной памяти.
export async function collectTokenTransactions(mint: string): Promise<{
  trades: NormalizedTrade[];
  creationTime: number;
}> {
  console.log(`\n📚 Ищем покупки и продажи: ${mint}`);

  const token = getTokenSignature.get(mint) as
    { signature: string | null } | undefined;

  if (!token?.signature) {
    throw new Error("Не найдена signature создания токена");
  }

  const creationTime = await getCreationBlockTime(token.signature);
  const endTime = creationTime + 120;

  console.log("Начало:", new Date(creationTime * 1000).toISOString());

  console.log("Конец:", new Date(endTime * 1000).toISOString());

  const trades: NormalizedTrade[] = [];

  // Дедупликация по signature.
  const seenSignatures = new Set<string>();

  let paginationToken: string | undefined;
  let pageNumber = 0;

  do {
    pageNumber++;

    if (pageNumber > MAX_PAGES) {
      throw new Error("Превышен лимит страниц. История собрана не полностью.");
    }

    const page = await heliusScan(mint, creationTime, endTime, paginationToken);

    const transactions = page.data ?? [];

    for (const transaction of transactions) {
      if (!transaction.signature) continue;

      if (seenSignatures.has(transaction.signature)) continue;

      const blockTime = getBlockTime(transaction);

      if (blockTime == null) {
        throw new Error(`Не найден blockTime: ${transaction.signature}`);
      }

      // Проверяем, что транзакция попадает в нужные две минуты.
      if (blockTime < creationTime || blockTime >= endTime) {
        continue;
      }

      const trade = normalizeTrade(transaction, mint);

      seenSignatures.add(transaction.signature);
      trades.push(trade);
    }

    console.log(
      `Страница ${pageNumber}: получено ${transactions.length} операций`,
    );

    paginationToken = page.paginationToken;

    // Если Helius остановил сканирование по бюджету,
    // а продолжения нет, нельзя считать результат полным.
    if (!paginationToken && page.scan?.stoppedOn === "budget") {
      throw new Error(
        "Helius достиг лимита сканирования. История может быть неполной.",
      );
    }
  } while (paginationToken);

  console.log("✅ Сделки получены");
  console.log(
    "Покупок:",
    trades.filter((trade) => trade.type === "buy").length,
  );
  console.log(
    "Продаж:",
    trades.filter((trade) => trade.type === "sell").length,
  );
  console.log("Всего:", trades.length);

  return {
    trades,
    creationTime,
  };
}
