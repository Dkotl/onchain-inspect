/**
 * Pump.fun historical strategy optimizer.
 * Reads SQLite tokens(mint, init_date, token_json, transactions_list).
 * Assumes transaction timestamps are Unix seconds and transactions_list is JSON.
 *
 * Install: npm i better-sqlite3 && npm i -D @types/better-sqlite3 tsx typescript
 * Run:    npx tsx optimize.ts ./tokens.db
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

 type Trade = {
  type: 'buy' | 'sell'; signature?: string; wallet: string; timestamp: number;
  solAmount: number; quoteAmount?: number; quoteCurrency?: string; tokenAmount: number;
};
 type TokenRow = { mint: string; init_date: string; token_json: string; transactions_list: string };
 type TokenData = { mint: string; createdAt: number; name: string; symbol: string; trades: Trade[] };
 type Params = {
  concentrationMax: number; concentrationWindowSec: number; buyCountMin: number;
  buyCountMax: number; countWindowStartSec: number; countWindowEndSec: number;
  entrySec: number; holdSec: number; sizeSol: number;
 };
 type Result = { params: Params; trades: number; wins: number; losses: number; winRate: number;
  netPnlSol: number; roiPct: number; profitFactor: number; maxDrawdownPct: number;
  avgPnlSol: number; test?: Metrics };
 type Metrics = Omit<Result, 'params' | 'test'>;

const DB_PATH = process.argv[2] ?? './tokens.db';
const OUT_DIR = path.resolve('./optimizer-results');
const CONFIG = {
  trainFraction: 0.70,
  minTrainTrades: 20,
  minTestTrades: 8,
  // Conservative editable assumptions; these are NOT asserted to be exact Pump.fun fees.
  feePerSidePct: 1.0,
  slippagePerSideBps: 100,
  // Additional size impact: each SOL of order size adds this many bps per side.
  sizeImpactBpsPerSol: 250,
  maxEntryDelaySec: 3,
  maxExitDelaySec: 15,
  // Ignore non-SOL quote trades; this version reports PnL in SOL.
  quoteCurrency: 'SOL',
};

const GRID = {
  concentrationMax: [0.25, 0.2934, 0.35, 0.40],
  concentrationWindowSec: [3, 5],
  buyCountMin: [0, 1],
  buyCountMax: [3, 5, 7],
  countWindowStartSec: [2, 3],
  countWindowEndSec: [5, 7],
  entrySec: [3, 5, 7, 10],
  // Time-based exit only: no take-profit or stop-loss.
  holdSec: [15, 30, 45, 60, 90, 120, 180],
  sizeSol: [0.05, 0.10, 0.20],
};

function safeJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function loadTokens(dbPath: string): TokenData[] {
  if (!fs.existsSync(dbPath)) throw new Error(`SQLite file not found: ${dbPath}`);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT mint, init_date, token_json, transactions_list FROM tokens').all() as TokenRow[];
    return rows.map(row => {
      const meta = safeJson<any>(row.token_json, {});
      const raw = safeJson<Trade[]>(row.transactions_list, []);
      const trades = raw.filter(t => t && (t.type === 'buy' || t.type === 'sell') &&
        t.quoteCurrency === CONFIG.quoteCurrency && Number.isFinite(Number(t.timestamp)) &&
        Number(t.solAmount) > 0 && Number(t.tokenAmount) > 0 && !!t.wallet)
        .map(t => ({ ...t, timestamp: Number(t.timestamp), solAmount: Number(t.solAmount), tokenAmount: Number(t.tokenAmount) }))
        .sort((a, b) => a.timestamp - b.timestamp);
      const createdAt = Number(row.init_date) || Number(meta.timestamp) || (trades[0]?.timestamp ?? 0);
      return { mint: row.mint, createdAt, name: String(meta.name ?? ''), symbol: String(meta.symbol ?? ''), trades };
    }).filter(t => t.trades.length >= 3 && t.createdAt > 0);
  } finally { db.close(); }
}
function price(t: Trade): number { return t.solAmount / t.tokenAmount; }
function featuresPass(token: TokenData, p: Params): boolean {
  const start = token.createdAt;
  const concentrationTrades = token.trades.filter(t => t.type === 'buy' && t.timestamp >= start && t.timestamp <= start + p.concentrationWindowSec);
  const buyVolByWallet = new Map<string, number>();
  for (const t of concentrationTrades) buyVolByWallet.set(t.wallet, (buyVolByWallet.get(t.wallet) ?? 0) + t.solAmount);
  const totalBuyVol = [...buyVolByWallet.values()].reduce((a, b) => a + b, 0);
  if (totalBuyVol <= 0) return false;
  const largestShare = Math.max(...buyVolByWallet.values()) / totalBuyVol;
  const buysInWindow = token.trades.filter(t => t.type === 'buy' &&
    t.timestamp >= start + p.countWindowStartSec && t.timestamp <= start + p.countWindowEndSec).length;
  return largestShare <= p.concentrationMax && buysInWindow >= p.buyCountMin && buysInWindow <= p.buyCountMax;
}
function executionPrice(rawPrice: number, side: 'buy' | 'sell', sizeSol: number): number {
  const bps = CONFIG.slippagePerSideBps + CONFIG.sizeImpactBpsPerSol * sizeSol;
  const slip = bps / 10_000;
  return side === 'buy' ? rawPrice * (1 + slip) : rawPrice * (1 - slip);
}
function simulateToken(token: TokenData, p: Params): number | null {
  if (!featuresPass(token, p)) return null;
  const entryTime = token.createdAt + p.entrySec;
  // Use the first observed market trade at/after the scheduled entry time as
  // a price proxy. The historical dataset does not contain our own execution.
  const entryTrade = token.trades.find(t => t.timestamp >= entryTime && t.timestamp <= entryTime + CONFIG.maxEntryDelaySec);
  if (!entryTrade) return null;
  const rawBuyPx = price(entryTrade);
  const buyPx = executionPrice(rawBuyPx, 'buy', p.sizeSol);
  if (!(buyPx > 0)) return null;

  const tokenQty = p.sizeSol / buyPx;
  const fee = CONFIG.feePerSidePct / 100;
  const entryCost = p.sizeSol * (1 + fee);
  const exitTime = entryTrade.timestamp + p.holdSec;
  const lastAllowed = exitTime + CONFIG.maxExitDelaySec;
  // Strictly time-based exit: ignore all interim price moves. Exit at the
  // first observed trade at/after the holding period, within the delay window.
  const exitTrade = token.trades.find(t => t.timestamp >= exitTime && t.timestamp <= lastAllowed);
  if (!exitTrade) return null;

  const sellPx = executionPrice(price(exitTrade), 'sell', p.sizeSol);
  if (!(sellPx > 0)) return null;
  const grossOut = tokenQty * sellPx;
  const netOut = grossOut * (1 - fee);
  return netOut - entryCost;
}
function metrics(tokens: TokenData[], p: Params): Metrics {
  const pnls: number[] = [];
  for (const token of tokens) { const pnl = simulateToken(token, p); if (pnl !== null && Number.isFinite(pnl)) pnls.push(pnl); }
  const wins = pnls.filter(x => x > 0).length;
  const losses = pnls.filter(x => x < 0).length;
  const grossWin = pnls.filter(x => x > 0).reduce((a,b) => a+b, 0);
  const grossLoss = Math.abs(pnls.filter(x => x < 0).reduce((a,b) => a+b, 0));
  let equity = 0, peak = 0, maxDd = 0;
  for (const pnl of pnls) { equity += pnl; peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity); }
  const netPnlSol = pnls.reduce((a,b) => a+b, 0);
  const invested = pnls.length * p.sizeSol;
  return { trades: pnls.length, wins, losses, winRate: pnls.length ? wins / pnls.length : 0,
    netPnlSol, roiPct: invested ? netPnlSol / invested * 100 : 0,
    profitFactor: grossLoss ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
    maxDrawdownPct: invested ? maxDd / invested * 100 : 0,
    avgPnlSol: pnls.length ? netPnlSol / pnls.length : 0 };
}
function* combinations<T extends Record<string, number>>(obj: { [K in keyof T]: number[] }): Generator<T> {
  const keys = Object.keys(obj) as (keyof T)[];
  const cur: Partial<T> = {};
  function* walk(i: number): Generator<T> {
    if (i === keys.length) { yield cur as T; return; }
    const key = keys[i];
    //@ts-ignore
    for (const v of obj[key]) { cur[key] = v; yield* walk(i + 1); }
  }
  yield* walk(0);
}
function csvEscape(v: unknown): string { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

function main() {
  const tokens = loadTokens(DB_PATH).sort((a,b) => a.createdAt - b.createdAt);
  if (!tokens.length) throw new Error('No usable SOL-quoted tokens/trades found in the tokens table.');
  const split = Math.max(1, Math.floor(tokens.length * CONFIG.trainFraction));
  const train = tokens.slice(0, split), test = tokens.slice(split);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Loaded ${tokens.length} tokens (${train.length} train / ${test.length} test)`);
  console.log(`Exit: time-based only (no TP/SL). Costs: ${CONFIG.feePerSidePct}% fee per side; ${CONFIG.slippagePerSideBps} bps base slippage per side + size impact.`);
  const results: Result[] = [];
  let checked = 0;
  for (const p of combinations<Params>(GRID as any)) {
    if (p.countWindowEndSec <= p.countWindowStartSec) continue;
    const m = metrics(train, p);
    if (m.trades < CONFIG.minTrainTrades) continue;
    results.push({ params: p, ...m });
    checked++;
  }
  // Rank only on the training period. Test period is strictly report-only.
  results.sort((a,b) => (b.netPnlSol / Math.max(1,b.trades)) - (a.netPnlSol / Math.max(1,a.trades)) ||
    b.profitFactor - a.profitFactor || a.maxDrawdownPct - b.maxDrawdownPct);
  const top = results.slice(0, 100);
  for (const r of top) {
    const t = metrics(test, r.params);
    r.test = t;
  }
  const report = { generatedAt: new Date().toISOString(), database: path.resolve(DB_PATH),
    config: CONFIG, tokenCount: tokens.length, trainTokens: train.length, testTokens: test.length,
    combinationsWithEnoughTrades: checked, note: 'Time-based exits only; no take-profit or stop-loss. Parameters ranked on train only. Test metrics are out-of-sample and must not be used to retune on this same test split. Entry/exit prices are approximated using observed trades.',
    topResults: top };
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  const headers = ['rank','trainTrades','trainWinRate','trainPnlSOL','trainROI_pct','trainPF','trainMaxDD_pct',
    'testTrades','testWinRate','testPnlSOL','testROI_pct','testPF','testMaxDD_pct','params'];
  const lines = [headers.join(',')];
  top.forEach((r,i) => lines.push([
    i+1,r.trades,r.winRate,r.netPnlSol,r.roiPct,r.profitFactor,r.maxDrawdownPct,
    r.test?.trades ?? 0,r.test?.winRate ?? 0,r.test?.netPnlSol ?? 0,r.test?.roiPct ?? 0,
    r.test?.profitFactor ?? 0,r.test?.maxDrawdownPct ?? 0,JSON.stringify(r.params)
  ].map(csvEscape).join(',')));
  fs.writeFileSync(path.join(OUT_DIR, 'top-results.csv'), lines.join('\n'));
  console.log(`Evaluated ${checked} parameter sets with >= ${CONFIG.minTrainTrades} train trades.`);
  console.log(`Saved ${path.join(OUT_DIR, 'report.json')} and top-results.csv`);
  if (top[0]) {
    console.log('\nBest TRAIN-ranked configuration:');
    console.log(JSON.stringify({ params: top[0].params, train: { trades: top[0].trades, winRate: top[0].winRate,
      pnlSol: top[0].netPnlSol, roiPct: top[0].roiPct, profitFactor: top[0].profitFactor,
      maxDrawdownPct: top[0].maxDrawdownPct }, test: top[0].test }, null, 2));
  } else console.log('No configuration passed the minimum train trade count. Lower minTrainTrades or expand the dataset.');
}
main();
