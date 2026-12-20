
import { parentPort, workerData } from 'node:worker_threads';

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

type WorkerConfig = {
  feePerSidePct: number;
  slippagePerSideBps: number;
  sizeImpactBpsPerSol: number;
  maxEntryDelaySec: number;
  quoteCurrency: string;
};

type WorkerInput = {
  train: TokenData[];
  test: TokenData[];
  config: WorkerConfig;
};

type Task = {
  id: number;
  params: Params[];
};

const { train, test, config } = workerData as WorkerInput;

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

function price(t: Trade): number {
  return t.solAmount / t.tokenAmount;
}

function executionPrice(
  rawPrice: number,
  side: 'buy' | 'sell',
  sizeSol: number
): number {
  const bps =
    config.slippagePerSideBps +
    config.sizeImpactBpsPerSol * sizeSol;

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

  const entryTrade = token.trades.find(t =>
    t.timestamp >= entryTime &&
    t.timestamp <= entryTime + config.maxEntryDelaySec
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
  const fee = config.feePerSidePct / 100;
  const entryCost = p.sizeSol * (1 + fee);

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

function evaluateParams(p: Params): Evaluation {
  const trainResult = evaluate(train, p);
  const testResult = evaluate(test, p);

  return {
    params: p,
    train: trainResult.metrics,
    test: testResult.metrics,
    trainDiagnostics: trainResult.diagnostics,
    testDiagnostics: testResult.diagnostics,
  };
}

parentPort!.on('message', (task: Task) => {
  try {
    const results = task.params.map(evaluateParams);

    parentPort!.postMessage({
      id: task.id,
      results,
    });
  } catch (error) {
    parentPort!.postMessage({
      id: task.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
