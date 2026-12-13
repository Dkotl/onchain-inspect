import WebSocket from "ws";

import { WS_URL } from "../config.js";
import { saveToken } from "../database/db.js";

let ws: WebSocket | undefined;

let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelay = 1000;

const processed = new Set<string>();

export function connectPumpPortal() {
  // console.log("Подключаемся к PumpPortal...");

  ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    // console.log("🟢 Подключено к PumpPortal");

    reconnectDelay = 1000;

    ws?.send(
      JSON.stringify({
        method: "subscribeNewToken",
      }),
    );

    // console.log("Ожидаем новые токены Pump.fun...");
  });

  ws.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());

      if (data.txType !== "create") return;
      if (!data.mint) return;

      if (processed.has(data.mint)) return;

      processed.add(data.mint);

      if (processed.size > 10000) {
        const first = processed.values().next().value;

        if (first) {
          processed.delete(first);
        }
      }

      const saved = saveToken(data);

      if (saved) {
        // console.log("\n💾 Токен сохранён:", data.mint);
      } else {
        // console.log("\nТокен уже существует:", data.mint);
      }

      // console.log("\n🆕 НОВЫЙ ТОКЕН PUMP.FUN");
      // console.log("--------------------------------");
      // console.log(data);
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
      connectPumpPortal();
    }, reconnectDelay);

    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  });
}

export function disconnectPumpPortal() {
  clearTimeout(reconnectTimer);

  if (ws) {
    ws.removeAllListeners();
    ws.close();
    ws = undefined;
  }
}
