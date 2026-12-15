import type { Statement } from "better-sqlite3";
import { db } from "../../database/db.js";
import { Candidate } from "./types.js";

interface PositionCount {
  count: number;
}

export const getCandidates: Statement<[], Candidate> = db.prepare(`
  SELECT mint, name, symbol
  FROM tokens
  WHERE security_status = 'passed'
    AND analytics_json IS NOT NULL
    AND strategy_checked_at IS NOT NULL
    AND position_status IS NULL
  ORDER BY received_at ASC
`);

export const countPositions: Statement<[], PositionCount> = db.prepare(`
  SELECT COUNT(*) AS count
  FROM tokens
  WHERE position_status IN ('buying', 'open')
`);

export const reserveBuy: Statement<[number, string]> = db.prepare(`
  UPDATE tokens
  SET position_status = 'buying',
      entry_sol = ?,
      buy_signature = NULL,
      sell_signature = NULL
  WHERE mint = ?
    AND position_status IS NULL
`);

export const finishBuy: Statement<[number, string, string, string, string]> =
  db.prepare(`
  UPDATE tokens
  SET position_status = 'open',
      entry_sol = ?,
      token_amount_raw = ?,
      buy_signature = ?,
      opened_at = ?
  WHERE mint = ?
    AND position_status = 'buying'
`);

export const resetBuy: Statement<[string]> = db.prepare(`
  UPDATE tokens
  SET position_status = NULL,
      entry_sol = NULL,
      token_amount_raw = NULL,
      buy_signature = NULL
  WHERE mint = ?
    AND position_status = 'buying'
`);
export const deleteToken: Statement<[string]> = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
`);
