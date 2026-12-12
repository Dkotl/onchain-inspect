
import WebSocket from "ws";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const WS_URL = "wss://pumpportal.fun/api/data";

// Создаём папку для базы
const dataDir = path.resolve("data");
fs.mkdirSync(dataDir, { recursive: true });

// Подключаем SQLite
const db = new Database(path.join(dataDir, "tokens.db"));

db.pragma("journal_mode = WAL");

// Создаём таблицу
db.exec(`
  CREATE TABLE IF NOT EXISTS tokens (
    mint TEXT PRIMARY KEY,
    signature TEXT,
    name TEXT,
    symbol TEXT,
    creator TEXT,
    tx_type TEXT,
    initial_buy REAL,
    sol_amount REAL,
    market_cap_sol REAL,
    bonding_curve_key TEXT,
    v_tokens_in_bonding_curve REAL,
    v_sol_in_bonding_curve REAL,
    uri TEXT,
    is_mayhem_mode INTEGER,
    pool TEXT,
    received_at TEXT NOT NULL,
    raw_json TEXT NOT NULL
  )
`);

// Подготовленный запрос на сохранение
const insertToken = db.prepare(`
  INSERT OR IGNORE INTO tokens (
    mint,
    signature,
    name,
    symbol,
    creator,
    tx_type,
    initial_buy,
    sol_amount,
    market_cap_sol,
    bonding_curve_key,
    v_tokens_in_bonding_curve,
    v_sol_in_bonding_curve,
    uri,
    is_mayhem_mode,
    pool,
    received_at,
    raw_json
  ) VALUES (
    @mint,
    @signature,
    @name,
    @symbol,
    @creator,
    @tx_type,
    @initial_buy,
    @sol_amount,
    @market_cap_sol,
    @bonding_curve_key,
    @v_tokens_in_bonding_curve,
    @v_sol_in_bonding_curve,
    @uri,
    @is_mayhem_mode,
    @pool,
    @received_at,
    @raw_json
  )
`);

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

      if (data.txType !== "create") return;
      if (!data.mint) return;

      if (processed.has(data.mint)) return;
      processed.add(data.mint);

      if (processed.size > 10000) {
        const first = processed.values().next().value;
        if (first) processed.delete(first);
      }

      // Время получения события ботом
      const receivedAt = new Date().toISOString();

      // Сохраняем токен в SQLite
      const result = insertToken.run({
        mint: data.mint,
        signature: data.signature ?? null,
        name: data.name ?? null,
        symbol: data.symbol ?? null,
        creator: data.traderPublicKey ?? null,
        tx_type: data.txType ?? null,
        initial_buy: data.initialBuy ?? null,
        sol_amount: data.solAmount ?? null,
        market_cap_sol: data.marketCapSol ?? null,
        bonding_curve_key: data.bondingCurveKey ?? null,
        v_tokens_in_bonding_curve: data.vTokensInBondingCurve ?? null,
        v_sol_in_bonding_curve: data.vSolInBondingCurve ?? null,
        uri: data.uri ?? null,
        is_mayhem_mode: data.is_mayhem_mode == null
          ? null
          : Number(data.is_mayhem_mode),
        pool: data.pool ?? null,
        received_at: receivedAt,
        raw_json: JSON.stringify(data),
      });

      if (result.changes > 0) {
        console.log("💾 Токен сохранён в SQLite:", data.mint);
      } else {
        console.log("Токен уже существует в базе:", data.mint);
      }

      console.log("\n🆕 НОВЫЙ ТОКЕН PUMP.FUN");
      console.log("--------------------------------");
      console.log(data);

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

  db.close();

  process.exit(0);
});

connect();
