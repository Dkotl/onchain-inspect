import type { Statement } from "better-sqlite3";
import { db } from "../../database/db.js";
import type { Candidate } from "./types.js";

interface PositionCount {
  count: number;
}

export interface OpenPosition {
  mint: string;
  token_amount_raw: string;
  buy_signature: string | null;
  opened_at: string;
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
  WHERE position_status IN ('buying', 'open', 'selling')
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

export const finishBuy: Statement<
  [number, string, string, string, string]
> = db.prepare(`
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

export const getOpenPositions: Statement<[], OpenPosition> = db.prepare(`
  SELECT mint, token_amount_raw, buy_signature, opened_at
  FROM tokens
  WHERE position_status = 'open'
    AND opened_at IS NOT NULL
  ORDER BY opened_at ASC
`);

export const reserveSell: Statement<[string]> = db.prepare(`
  UPDATE tokens
  SET position_status = 'selling'
  WHERE mint = ?
    AND position_status = 'open'
`);

export const finishSell: Statement<[string, string]> = db.prepare(`
  UPDATE tokens
  SET position_status = NULL,
      entry_sol = NULL,
      token_amount_raw = NULL,
      buy_signature = NULL,
      sell_signature = ?
  WHERE mint = ?
    AND position_status = 'selling'
`);

export const resetSell: Statement<[string]> = db.prepare(`
  UPDATE tokens
  SET position_status = 'open'
  WHERE mint = ?
    AND position_status = 'selling'
`);

export const deleteToken: Statement<[string]> = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
`);
