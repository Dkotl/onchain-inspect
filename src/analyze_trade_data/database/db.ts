import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { NewTokenEvent } from "../../lib/types.js";

const DB_DIR = path.resolve(process.cwd(), "data");
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db = new Database(path.join(DB_DIR, "tokens.db"));

// Оптимизация производительности SQLite
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS tokens (
    mint TEXT PRIMARY KEY,
    init_date NUMERIC NOT NULL,
    token_json TEXT NOT NULL,
    transactions_list TEXT NOT NULL DEFAULT '[]'
  );
`);

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO tokens (mint, init_date, token_json)
  VALUES (@mint, @init_date, @token_json)
`);
const updateTransactionsStmt = db.prepare(`
  UPDATE tokens
  SET transactions_list = @transactions_list
  WHERE mint = @mint
`);

export function saveToken(
  mint: string,
  creation_date: number,
  token: NewTokenEvent,
): void {
  insertStmt.run({
    mint: mint,
    init_date: creation_date,
    token_json: JSON.stringify(token),
  });
}

export function updateTokenTransactions(
  mint: string,
  transactions: unknown[],
): void {
  updateTransactionsStmt.run({
    mint,
    transactions_list: JSON.stringify(transactions),
  });
}

export function getAllTokens(){
  const stmt = db.prepare(`
    SELECT mint, init_date, token_json, transactions_list
    FROM tokens
  `);
  return stmt.all();
}

export function closeDb(): void {
  db.close();
}
