
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

type Trade = {
  type: 'buy' | 'sell';
  signature?: string;
  wallet: string;
  timestamp: number;
  solAmount: number;
  quoteAmount?: number;
  quoteCurrency?: string;
  tokenAmount: number;
};

type TokenRow = {
  mint: string;
  init_date: string;
  token_json: string;
  transactions_list: string;
};

type TokenData = {
  mint: string;
  createdAt: number;
  trades: Trade[];
};

type Params = {
  concentrationMax: number;
  concentrationWindowSec: number;
  buyCountMin: number;
  buyCountMax: number;
  countWindowStartSec: number;
  countWindowEndSec: number;
  entrySec: number;
  holdSec: number;
  maxExitDelaySec: number;
  sizeSol: number;
};

type Diagnostics = {
  total: number;
  failedConcentration: number;
  failedBuyCount: number;
  passedSignal: number;
  noEntry: number;
  noExit: number;
  invalidPrice: number;
  completed: number;
};

type Metrics = {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnlSol: number;
  roiPct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  avgPnlSol: number;
};

type Evaluation = {
  params: Params;
  train: Metrics;
  test: Metrics;
  trainDiagnostics: Diagnostics;
  testDiagnostics: Diagnostics;
};

const DB_PATH = process.argv[2] ?? './data/tokens.db';
const OUT_DIR = path.resolve('./optimizer-results');

const CONFIG = {
  trainFraction: 0.70,

  // Не отбрасываем комбинации по минимальному количеству сделок.
  // Все результаты сохраняются, но малые выборки нужно оценивать осторожно.

  feePerSidePct: 1.0,
  slippagePerSideBps: 100,
  sizeImpactBpsPerSol: 250,

  maxEntryDelaySec: 15,
  quoteCurrency: 'SOL',

  // Не использовать первую сделку как временную точку отсчёта.
  creationTimeOnly: true,

  topResults: 100,
};

const GRID = {
  concentrationMax: [0.25, 0.2934, 0.35, 0.40, 0.50, 0.60],
  concentrationWindowSec: [3, 5],

  buyCountMin: [0, 1, 2],
  buyCountMax: [3, 5, 7, 10, 15],

  countWindowStartSec: [2, 3],
  countWindowEndSec: [5, 7, 10],

  entrySec: [3, 5, 7, 10, 15],
  holdSec: [15, 30, 45, 60, 90, 120, 180],

  maxExitDelaySec: [5, 15, 30, 60],

  sizeSol: [0.05],
};

function safeJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function loadTokens(dbPath: string): TokenData[] {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite file not found: ${dbPath}`);
  }

  const db = new Database(dbPath, {
    readonly: true,
    fileMustExist: true,
  });

  try {
    const rows = db.prepare(
      'SELECT mint, init_date, token_json, transactions_list FROM tokens'
    ).all() as TokenRow[];

    return rows.map(row => {
      const meta = safeJson<any>(row.token_json, {});
      const raw = safeJson<Trade[]>(row.transactions_list, []);

      const trades = raw
        .filter(t =>
          t &&
          (t.type === 'buy' || t.type === 'sell') &&
          t.quoteCurrency === CONFIG.quoteCurrency &&
          Number.isFinite(Number(t.timestamp)) &&
          Number(t.solAmount) > 0 &&
          Number(t.tokenAmount) > 0 &&
          typeof t.wallet === 'string'
        )
        .map(t => ({
          ...t,
          timestamp: Number(t.timestamp),
          solAmount: Number(t.solAmount),
          tokenAmount: Number(t.tokenAmount),
        }))
        .sort((a, b) => a.timestamp - b.timestamp);

      // Только фактическое время создания.
      const createdAt =
        Number(row.init_date) ||
        Number(meta.timestamp) ||
        0;

      return {
        mint: row.mint,
        createdAt,
        trades,
      };
    }).filter(t => t.createdAt > 0 && t.trades.length >= 2);
  } finally {
    db.close();
  }
}

function price(t: Trade): number {
  return t.solAmount / t.tokenAmount;
}

function executionPrice(
  rawPrice: number,
  side: 'buy' | 'sell',
  sizeSol: number
): number {
  const bps =
    CONFIG.slippagePerSideBps +
    CONFIG.sizeImpactBpsPerSol * sizeSol;

  const slip = bps / 10000;

  return side === 'buy'
    ? rawPrice * (1 + slip)
    : rawPrice * (1 - slip);
}

function checkSignal(
  token: TokenData,
  p: Params,
  diagnostics: Diagnostics
): boolean {
  const start = token.createdAt;

  const concentrationTrades = token.trades.filter(t =>
    t.type === 'buy' &&
    t.timestamp >= start &&
    t.timestamp <= start + p.concentrationWindowSec
  );

  const walletVolumes = new Map<string, number>();

  for (const t of concentrationTrades) {
    walletVolumes.set(
      t.wallet,
      (walletVolumes.get(t.wallet) ?? 0) + t.solAmount
    );
  }

  const totalVolume = [...walletVolumes.values()]
    .reduce((a, b) => a + b, 0);

  // Если покупок нет, невозможно вычислить концентрацию.
  if (totalVolume <= 0) {
    diagnostics.failedConcentration++;
    return false;
  }

  const largestShare =
    Math.max(...walletVolumes.values()) / totalVolume;

  if (largestShare > p.concentrationMax) {
    diagnostics.failedConcentration++;
    return false;
  }

  const buys = token.trades.filter(t =>
    t.type === 'buy' &&
    t.timestamp >= start + p.countWindowStartSec &&
    t.timestamp <= start + p.countWindowEndSec
  ).length;

  if (buys < p.buyCountMin || buys > p.buyCountMax) {
    diagnostics.failedBuyCount++;
    return false;
  }

  diagnostics.passedSignal++;
  return true;
}

function simulateToken(
  token: TokenData,
  p: Params,
  diagnostics: Diagnostics
): number | null {
  if (!checkSignal(token, p, diagnostics)) {
    return null;
  }

  const entryTime = token.createdAt + p.entrySec;

  // Используем первую наблюдаемую рыночную сделку после запланированного входа.
  const entryTrade = token.trades.find(t =>
    t.timestamp >= entryTime &&
    t.timestamp <= entryTime + CONFIG.maxEntryDelaySec
  );

  if (!entryTrade) {
    diagnostics.noEntry++;
    return null;
  }

  const rawBuyPrice = price(entryTrade);
  const buyPrice = executionPrice(rawBuyPrice, 'buy', p.sizeSol);

  if (!Number.isFinite(buyPrice) || buyPrice <= 0) {
    diagnostics.invalidPrice++;
    return null;
  }

  const tokenQty = p.sizeSol / buyPrice;
  const fee = CONFIG.feePerSidePct / 100;

  const entryCost = p.sizeSol * (1 + fee);

  // Время выхода отсчитывается от фактического времени входа.
  const exitTime = entryTrade.timestamp + p.holdSec;

  const exitTrade = token.trades.find(t =>
    t.timestamp >= exitTime &&
    t.timestamp <= exitTime + p.maxExitDelaySec
  );

  if (!exitTrade) {
    diagnostics.noExit++;
    return null;
  }

  const rawSellPrice = price(exitTrade);
  const sellPrice = executionPrice(rawSellPrice, 'sell', p.sizeSol);

  if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
    diagnostics.invalidPrice++;
    return null;
  }

  const grossOut = tokenQty * sellPrice;
  const netOut = grossOut * (1 - fee);

  diagnostics.completed++;

  return netOut - entryCost;
}

function emptyDiagnostics(total: number): Diagnostics {
  return {
    total,
    failedConcentration: 0,
    failedBuyCount: 0,
    passedSignal: 0,
    noEntry: 0,
    noExit: 0,
    invalidPrice: 0,
    completed: 0,
  };
}

function calculateMetrics(
  pnls: number[],
  sizeSol: number
): Metrics {
  const wins = pnls.filter(x => x > 0);
  const losses = pnls.filter(x => x < 0);

  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));

  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;

  for (const pnl of pnls) {
    equity += pnl;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }

  const netPnlSol = pnls.reduce((a, b) => a + b, 0);
  const invested = pnls.length * sizeSol;

  return {
    trades: pnls.length,
    wins: wins.length,
    losses: losses.length,
    winRate: pnls.length ? wins.length / pnls.length : 0,
    netPnlSol,
    roiPct: invested ? netPnlSol / invested * 100 : 0,
    profitFactor: grossLoss
      ? grossWin / grossLoss
      : grossWin > 0 ? Infinity : 0,
    maxDrawdownPct: invested
      ? maxDrawdown / invested * 100
      : 0,
    avgPnlSol: pnls.length
      ? netPnlSol / pnls.length
      : 0,
  };
}

function evaluate(
  tokens: TokenData[],
  p: Params
): { metrics: Metrics; diagnostics: Diagnostics } {
  const diagnostics = emptyDiagnostics(tokens.length);
  const pnls: number[] = [];

  for (const token of tokens) {
    const pnl = simulateToken(token, p, diagnostics);

    if (pnl !== null && Number.isFinite(pnl)) {
      pnls.push(pnl);
    }
  }

  return {
    metrics: calculateMetrics(pnls, p.sizeSol),
    diagnostics,
  };
}

function* combinations<T extends Record<string, any>>(
  obj: { [K in keyof T]: readonly any[] }
): Generator<T> {
  const keys = Object.keys(obj) as (keyof T)[];
  const current: Partial<T> = {};

  function* walk(i: number): Generator<T> {
    if (i === keys.length) {
      yield { ...current } as T;
      return;
    }

    const key = keys[i];

    for (const value of obj[key]) {
      current[key] = value;
      yield* walk(i + 1);
    }
  }

  yield* walk(0);
}

function csvEscape(value: unknown): string {
  const s = String(value ?? '');

  return /[",\n]/.test(s)
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

function main() {
  const tokens = loadTokens(DB_PATH)
    .sort((a, b) => a.createdAt - b.createdAt);

  if (!tokens.length) {
    throw new Error('No usable SOL-quoted tokens/trades found.');
  }

  const split = Math.max(
    1,
    Math.floor(tokens.length * CONFIG.trainFraction)
  );

  const train = tokens.slice(0, split);
  const test = tokens.slice(split);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log(`Loaded ${tokens.length} tokens (${train.length} train / ${test.length} test)`);
  console.log('Time anchor: token creation only.');
  console.log('Exit: time-based only. No TP/SL.');
  console.log(`Fee: ${CONFIG.feePerSidePct}% per side.`);
  console.log(`Slippage: ${CONFIG.slippagePerSideBps} bps per side + size impact.`);

  const results: Evaluation[] = [];

  let totalCombinations = 0;

  for (const p of combinations<Params>(GRID as any)) {
    if (p.countWindowEndSec <= p.countWindowStartSec) continue;

    if (p.buyCountMax < p.buyCountMin) continue;

    if (p.concentrationWindowSec <= 0) continue;

    totalCombinations++;

    const trainResult = evaluate(train, p);
    const testResult = evaluate(test, p);

    results.push({
      params: p,
      train: trainResult.metrics,
      test: testResult.metrics,
      trainDiagnostics: trainResult.diagnostics,
      testDiagnostics: testResult.diagnostics,
    });
  }

  // Главный критерий — суммарный чистый PnL на train.
  // Число сделок показывается отдельно, а не скрывается фильтром.
  results.sort((a, b) =>
    b.train.netPnlSol - a.train.netPnlSol ||
    b.train.trades - a.train.trades ||
    a.train.maxDrawdownPct - b.train.maxDrawdownPct
  );

  const top = results.slice(0, CONFIG.topResults);

  // const report = {
  //   generatedAt: new Date().toISOString(),
  //   database: path.resolve(DB_PATH),
  //   config: CONFIG,
  //   grid: GRID,
  //   tokenCount: tokens.length,
  //   trainTokens: train.length,
  //   testTokens: test.length,
  //   totalCombinations,
  //   note:
  //     'All signal, entry and exit times are measured from token creation, except holding duration which starts from the observed entry execution proxy. No TP/SL. Tokens without signal or executable observed prices are skipped, not counted as losses. Ranking uses total train net PnL after modeled fees and slippage. Test results are report-only.',
  //   topResults: top,
  // };

  // fs.writeFileSync(
  //   path.join(OUT_DIR, 'report.json'),
  //   JSON.stringify(report, null, 2)
  // );

  const headers = [
    'rank',
    'trainTrades',
    'trainPnlSOL',
    'trainROI_pct',
    'trainWinRate',
    'trainPF',
    'trainMaxDD_pct',
    'testTrades',
    'testPnlSOL',
    'testROI_pct',
    'testWinRate',
    'testPF',
    'testMaxDD_pct',
    'trainSignals',
    'trainNoEntry',
    'trainNoExit',
    'params',
  ];

  const lines = [headers.join(',')];

  top.forEach((r, i) => {
    lines.push([
      i + 1,
      r.train.trades,
      r.train.netPnlSol,
      r.train.roiPct,
      r.train.winRate,
      r.train.profitFactor,
      r.train.maxDrawdownPct,
      r.test.trades,
      r.test.netPnlSol,
      r.test.roiPct,
      r.test.winRate,
      r.test.profitFactor,
      r.test.maxDrawdownPct,
      r.trainDiagnostics.passedSignal,
      r.trainDiagnostics.noEntry,
      r.trainDiagnostics.noExit,
      JSON.stringify(r.params),
    ].map(csvEscape).join(','));
  });

  fs.writeFileSync(
    path.join(OUT_DIR, 'top-results.csv'),
    lines.join('\n')
  );

  // Диагностика исходной комбинации, близкой к исходной стратегии.
  const baseline: Params = {
    concentrationMax: 0.2934,
    concentrationWindowSec: 5,
    buyCountMin: 0,
    buyCountMax: 5,
    countWindowStartSec: 2,
    countWindowEndSec: 5,
    entrySec: 5,
    holdSec: 60,
    maxExitDelaySec: 15,
    sizeSol: 0.05,
  };

  const baselineTrain = evaluate(train, baseline);
  const baselineTest = evaluate(test, baseline);

  const diagnosticReport = {
    baselineParams: baseline,
    train: baselineTrain,
    test: baselineTest,
    bestTrain: top[0] ?? null,
  };

  fs.writeFileSync(
    path.join(OUT_DIR, 'diagnostics.json'),
    JSON.stringify(diagnosticReport, null, 2)
  );

  // console.log(`Evaluated ${totalCombinations} parameter combinations.`);
  // console.log(`Saved results to ${OUT_DIR}`);

  // console.log('\nBASELINE DIAGNOSTICS');
  // console.log(JSON.stringify(diagnosticReport, null, 2));

  // if (top.length) {
  //   console.log('\nBEST TRAIN CONFIGURATION');
  //   console.log(JSON.stringify(top[0], null, 2));
  // }
}

main();
