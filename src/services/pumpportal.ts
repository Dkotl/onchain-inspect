import WebSocket from "ws";
import { WS_URL } from "../config.js";

export interface NewTokenEvent {
  mint: string;
  name: string;
  symbol: string;
  traderPublicKey: string;
  initialBuy: number;
  solAmount: number;
  bondingCurveKey: string;
  vTokensInBondingCurve: number;
  vSolInBondingCurve: number;
  marketCapSol: number;
  signature: string;
  txType: "create";
}

let ws: WebSocket | undefined;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelay = 1000;

export function connectPumpPortal(
  onNewToken: (token: NewTokenEvent) => void | Promise<void>,
) {
  ws = new WebSocket(WS_URL);

  ws.on("open", () => {
    console.log("🟢 Подключено к PumpPortal");
    reconnectDelay = 1000;

    ws?.send(
      JSON.stringify({
        method: "subscribeNewToken",
      }),
    );
  });

  ws.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());

      if (data.txType !== "create" || !data.mint) return;

      void onNewToken(data as NewTokenEvent);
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
      connectPumpPortal(onNewToken);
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
