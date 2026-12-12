import WebSocket from "ws";

const WS_URL = "wss://pumpportal.fun/api/data";

const processed = new Set<string>();

let ws: WebSocket;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelay = 1000;

function connect() {
  console.log("Подключаемся к PumpPortal...");

  ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    console.log("🟢 Подключено к PumpPortal");

    reconnectDelay = 1000;

    // Подписка только на создание новых токенов
    ws.send(
      JSON.stringify({
        method: "subscribeNewToken",
      }),
    );

    console.log("Ожидаем новые токены Pump.fun...");
  });

  ws.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());

      // Нас интересуют только новые токены
      if (data.txType !== "create") return;
      if (!data.mint) return;

      // Защита от дубликатов
      if (processed.has(data.mint)) return;

      processed.add(data.mint);

      if (processed.size > 10000) {
        const first = processed.values().next().value;
        if (first) processed.delete(first);
      }

      console.log("\n🆕 НОВЫЙ ТОКЕН PUMP.FUN");
      console.log("--------------------------------");
      console.log(":", data);
    } catch (error) {
      console.error("Ошибка обработки сообщения:", error);
    }
  });

  ws.on("error", (error) => {
    console.error("WebSocket ошибка:", error.message);
  });

  ws.on("close", () => {
    console.log("🔴 Соединение закрыто. Переподключаемся...");

    clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(() => {
      connect();
    }, reconnectDelay);

    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  });
}

process.on("SIGINT", () => {
  console.log("\nОстанавливаем бота...");

  clearTimeout(reconnectTimer);
  ws?.close();

  process.exit(0);
});

connect();
