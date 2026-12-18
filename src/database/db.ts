import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

import { DB_DIR, DB_FILE } from "../config.js";
import { NormalizedTrade } from "../services/analytics.js";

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
    price_history_json TEXT,
    strategy_checked_at TEXT,

    position_status TEXT,
    entry_sol REAL,
    token_amount_raw TEXT,
    buy_signature TEXT,
    sell_signature TEXT,
    opened_at TEXT
  )
`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_tokens_strategy_check
  ON tokens(security_status, strategy_checked_at)
`);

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

export function saveTokenAnalytics(
  mint: string,
  analytics: unknown,
  trades?: NormalizedTrade[],
  creationTime?: number,
) {
  const payload =
    trades && typeof creationTime === "number"
      ? { analytics, trades, creationTime }
      : analytics;

  const result = updateAnalytics.run(JSON.stringify(payload), mint);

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
db.exec(`
  CREATE TABLE IF NOT EXISTS token_transaction_history (
    mint TEXT PRIMARY KEY,
    creation_time INTEGER NOT NULL,
    trades_json TEXT NOT NULL,
    trades_count INTEGER NOT NULL,
    collected_at TEXT NOT NULL
  )
`);

const upsertTokenTransactionHistory = db.prepare(`
  INSERT INTO token_transaction_history (
    mint,
    creation_time,
    trades_json,
    trades_count,
    collected_at
  ) VALUES (?, ?, ?, ?, ?)

  ON CONFLICT(mint) DO UPDATE SET
    creation_time = excluded.creation_time,
    trades_json = excluded.trades_json,
    trades_count = excluded.trades_count,
    collected_at = excluded.collected_at
`);

export function saveTokenTransactionHistory(
  mint: string,
  trades: NormalizedTrade[],
  creationTime: number,
) {
  upsertTokenTransactionHistory.run(
    mint,
    creationTime,
    JSON.stringify(trades),
    trades.length,
    new Date().toISOString(),
  );
}
