import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

import { DB_DIR, DB_FILE } from "../config.js";

const dataDir = path.resolve(DB_DIR);

fs.mkdirSync(dataDir, { recursive: true });

const db: Database.Database = new Database(path.join(dataDir, DB_FILE));

export { db };

db.pragma("journal_mode = WAL");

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
    raw_json TEXT NOT NULL,

    security_status TEXT NOT NULL DEFAULT 'pending',
    security_checked_at TEXT,

    analytics_json TEXT,
    price_history_json TEXT
  )
`);

// Безопасное добавление поля для существующей базы.
const columns = db.prepare("PRAGMA table_info(tokens)").all() as Array<{
  name: string;
}>;

if (!columns.some((column) => column.name === "price_history_json")) {
  db.exec(`
    ALTER TABLE tokens
    ADD COLUMN price_history_json TEXT
  `);
}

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

const updateAnalytics = db.prepare(`
  UPDATE tokens
  SET analytics_json = ?
  WHERE mint = ?
`);

const selectTokensWithoutPrice = db.prepare(`
  SELECT mint, signature, name, symbol
  FROM tokens
  WHERE price_history_json IS NULL
  ORDER BY received_at ASC
`);

const updatePriceHistory = db.prepare(`
  UPDATE tokens
  SET price_history_json = ?
  WHERE mint = ?
`);

export function saveToken(data: any) {
  const receivedAt = new Date().toISOString();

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
    is_mayhem_mode:
      data.is_mayhem_mode == null ? null : Number(data.is_mayhem_mode),
    pool: data.pool ?? null,
    received_at: receivedAt,
    raw_json: JSON.stringify(data),
  });

  return result.changes > 0;
}

export function saveTokenAnalytics(mint: string, analytics: unknown) {
  const result = updateAnalytics.run(JSON.stringify(analytics), mint);

  if (result.changes === 0) {
    throw new Error(`Не удалось сохранить аналитику токена ${mint}`);
  }
}

export interface TokenWithoutPrice {
  mint: string;
  signature: string | null;
  name: string | null;
  symbol: string | null;
}

export function getTokensWithoutPrice(): TokenWithoutPrice[] {
  return selectTokensWithoutPrice.all() as TokenWithoutPrice[];
}

export function saveTokenPriceHistory(mint: string, priceHistory: unknown) {
  const result = updatePriceHistory.run(JSON.stringify(priceHistory), mint);

  if (result.changes === 0) {
    throw new Error(`Не удалось сохранить ценовую историю токена ${mint}`);
  }
}
