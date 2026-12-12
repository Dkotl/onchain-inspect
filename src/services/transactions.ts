import "dotenv/config";

import { HELIUS_API_KEY } from "../config.js";
import { db } from "../database/db.js";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

const MAX_PAGES = 50;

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

const getTokenSignature = db.prepare(`
  SELECT signature
  FROM tokens
  WHERE mint = ?
`);

const saveTransactions = db.prepare(`
  UPDATE tokens
  SET transactions_json = ?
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

    throw new Error(`Helius HTTP ${response.status}: ${message}`);
  }

  return (await response.json()) as ScanResponse;
}

function findInstructionNames(value: unknown): string[] {
  const names: string[] = [];

  function walk(item: unknown) {
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }

    if (!item || typeof item !== "object") return;

    const obj = item as Record<string, unknown>;

    for (const key of ["name", "instructionName", "instruction_name"]) {
      const value = obj[key];

      if (typeof value === "string") {
        names.push(value.toLowerCase());
      }
    }

    for (const child of Object.values(obj)) {
      if (typeof child === "object" && child !== null) {
        walk(child);
      }
    }
  }

  walk(value);

  return names;
}

function getTradeType(transaction: ScanTransaction): "buy" | "sell" {
  const names = findInstructionNames(transaction);

  if (names.some((name) => SELL_INSTRUCTIONS.includes(name))) {
    return "sell";
  }

  if (names.some((name) => BUY_INSTRUCTIONS.includes(name))) {
    return "buy";
  }

  throw new Error(`Не удалось определить тип сделки: ${transaction.signature}`);
}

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

export async function collectTokenTransactions(mint: string): Promise<void> {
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

  const allTrades: Array<Record<string, unknown>> = [];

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
      const blockTime = getBlockTime(transaction);

      if (blockTime == null) {
        console.log(
          "⚠️ Не удалось определить время транзакции:",
          transaction.signature,
        );

        console.log("Структура ответа:", JSON.stringify(transaction, null, 2));

        throw new Error(
          `У транзакции нет распознанного времени: ${transaction.signature}`,
        );
      }

      // Дополнительная проверка временного окна
      if (blockTime < creationTime || blockTime >= endTime) {
        continue;
      }

      const tradeType = getTradeType(transaction);

      allTrades.push({
        tradeType,
        signature: transaction.signature,
        slot: transaction.slot ?? null,
        blockTime,
        transaction,
      });
    }

    console.log(
      `Страница ${pageNumber}: найдено ${transactions.length} операций`,
    );

    paginationToken = page.paginationToken;

    if (!paginationToken && page.scan?.stoppedOn === "budget") {
      throw new Error(
        "Helius достиг лимита сканирования, история может быть неполной",
      );
    }
  } while (paginationToken);

  saveTransactions.run(JSON.stringify(allTrades), mint);

  const buys = allTrades.filter((tx) => tx.tradeType === "buy").length;
  const sells = allTrades.filter((tx) => tx.tradeType === "sell").length;

  console.log("✅ История сделок сохранена");
  console.log("Покупок:", buys);
  console.log("Продаж:", sells);
  console.log("Всего сделок:", allTrades.length);
}
function getBlockTime(transaction: ScanTransaction): number | null {
  const value =
    transaction.blockTime ??
    transaction.timestamp ??
    (transaction as any).time ??
    (transaction as any).parsed?.blockTime;

  if (typeof value === "number") {
    return value;
  }

  return null;
}
