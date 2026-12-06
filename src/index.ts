
import "dotenv/config";
import WebSocket from "ws";

interface NewTokenEvent {
  mint?: string;
  name?: string;
  symbol?: string;
  uri?: string;
  traderPublicKey?: string;
  signature?: string;
  marketCapSol?: number;
}

interface HeliusScanResponse {
  data?: unknown[];
  paginationToken?: string;
  scan?: {
    scannedTransactions?: number;
    matchedTransactions?: number;
    creditsCharged?: number;
    stoppedOn?: string;
  };
}

const WS_URL = "wss://pumpportal.fun/api/data";

const HELIUS_API_KEY = process.env.HELIUS_API_KEY;

const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

const WAIT_TIME_MS = 120_000;
const MAX_HELIUS_REQUESTS = 5;

const processedMints = new Set<string>();

async function analyzeToken(
  mint: string,
  tokenName: string,
  detectedAt: number
): Promise<void> {
  if (!HELIUS_API_KEY) {
    console.error("Не найден HELIUS_API_KEY в .env");
    return;
  }

  const startTime = Math.floor(detectedAt / 1000);
  const endTime = Math.floor((detectedAt + WAIT_TIME_MS) / 1000);

  console.log("\n================================");
  console.log("АНАЛИЗ ТОКЕНА:", tokenName);
  console.log("Mint:", mint);
  console.log("Запрашиваем сделки за первые 120 секунд...");
  console.log("================================");

  let paginationToken: string | undefined;
  let requestCount = 0;
  let totalTrades = 0;

  try {
    do {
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
                  programId: PUMP_PROGRAM,
                  instructions: [
                    "buy",
                    "buy_exact_sol_in",
                    "buy_v2",
                    "buy_exact_quote_in_v2",
                    "sell",
                    "sell_v2",
                  ],
                },
              ],
            },

            time: {
              gte: startTime,
              lt: endTime,
            },

            limit: 100,

            ...(paginationToken ? { paginationToken } : {}),
          }),
        }
      );

      if (!response.ok) {
        throw new Error(
          `Helius HTTP ${response.status}: ${await response.text()}`
        );
      }

      const result = (await response.json()) as HeliusScanResponse;

      requestCount++;

      const trades = result.data ?? [];
      totalTrades += trades.length;

      console.log(`\nСтраница ${requestCount}`);
      console.log("Найдено сделок:", trades.length);
      console.log(
        "Просканировано транзакций:",
        result.scan?.scannedTransactions ?? "Unknown"
      );
      console.log(
        "Потрачено кредитов:",
        result.scan?.creditsCharged ?? "Unknown"
      );

      for (const trade of trades) {
        console.log("\n--- ТРАНЗАКЦИЯ ---");
        console.log(JSON.stringify(trade, null, 2));
      }

      paginationToken = result.paginationToken;

    } while (
      paginationToken &&
      requestCount < MAX_HELIUS_REQUESTS
    );

    console.log("\n================================");
    console.log("РЕЗУЛЬТАТ АНАЛИЗА");
    console.log("Токен:", tokenName);
    console.log("Mint:", mint);
    console.log("Всего найдено сделок:", totalTrades);
    console.log("Запросов Helius:", requestCount);

    if (paginationToken) {
      console.log(
        "Внимание: достигнут лимит страниц. История может быть неполной."
      );
    }

    if (totalTrades === 0) {
      console.log("Сделки не найдены.");
    }

    console.log("================================\n");

  } catch (error) {
    console.error("Ошибка анализа Helius:", error);
  }
}

function startPumpFunScanner() {
  console.log("Подключаемся к PumpPortal...");

  const ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    console.log("Подключение успешно!");
    console.log("Ожидаем новые токены Pump.fun...");

    ws.send(
      JSON.stringify({
        method: "subscribeNewToken",
      })
    );
  });

  ws.on("message", (raw) => {
    try {
      const event = JSON.parse(raw.toString()) as NewTokenEvent;

      if (!event.mint) return;

      if (processedMints.has(event.mint)) return;

      processedMints.add(event.mint);

      const detectedAt = Date.now();

      console.log("\n================================");
      console.log("НОВЫЙ ТОКЕН PUMP.FUN");
      console.log("================================");
      console.log("Name:", event.name ?? "Unknown");
      console.log("Symbol:", event.symbol ?? "Unknown");
      console.log("Mint:", event.mint);
      console.log("Creator:", event.traderPublicKey ?? "Unknown");
      console.log("URI:", event.uri ?? "Unknown");
      console.log("Market Cap SOL:", event.marketCapSol ?? "Unknown");
      console.log("Signature:", event.signature ?? "Unknown");
      console.log("Обнаружен:", new Date(detectedAt).toLocaleString());
      console.log("================================");

      console.log("Ожидаем 120 секунд перед анализом...");

      setTimeout(() => {
        void analyzeToken(
          event.mint!,
          event.name ?? "Unknown",
          detectedAt
        );
      }, WAIT_TIME_MS);

    } catch (error) {
      console.error("Ошибка обработки сообщения:", error);
    }
  });

  ws.on("error", (error) => {
    console.error("WebSocket ошибка:", error.message);
  });

  ws.on("close", () => {
    console.log("WebSocket соединение закрыто");
  });
}

startPumpFunScanner();
