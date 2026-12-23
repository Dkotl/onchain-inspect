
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
  solanaBaseFeeLamportsPerSignature: number;
  solanaSignaturesPerTx: number;
  solanaPriorityFeeLamportsPerTx: number;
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

const input = workerData as WorkerInput;
const config = input.config;

// --------------------------------------------------
// Validation
// --------------------------------------------------

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0;
}

function validateConfig(): void {
  if (!isFiniteNonNegative(config.feePerSidePct) ||
      config.feePerSidePct >= 100) {
    throw new Error('Invalid feePerSidePct');
  }

  if (!Number.isInteger(config.solanaBaseFeeLamportsPerSignature) ||
      config.solanaBaseFeeLamportsPerSignature < 0) {
    throw new Error('Invalid solanaBaseFeeLamportsPerSignature');
  }

  if (!Number.isInteger(config.solanaSignaturesPerTx) ||
      config.solanaSignaturesPerTx < 1) {
    throw new Error('Invalid solanaSignaturesPerTx');
  }

  if (!Number.isInteger(config.solanaPriorityFeeLamportsPerTx) ||
      config.solanaPriorityFeeLamportsPerTx < 0) {
    throw new Error('Invalid solanaPriorityFeeLamportsPerTx');
  }

  if (!isFiniteNonNegative(config.slippagePerSideBps)) {
    throw new Error('Invalid slippagePerSideBps');
  }

  if (!isFiniteNonNegative(config.sizeImpactBpsPerSol)) {
    throw new Error('Invalid sizeImpactBpsPerSol');
  }

  if (!isFiniteNonNegative(config.maxEntryDelaySec)) {
    throw new Error('Invalid maxEntryDelaySec');
  }

  if (typeof config.quoteCurrency !== 'string' ||
      !config.quoteCurrency.trim()) {
    throw new Error('Invalid quoteCurrency');
  }
}

const LAMPORTS_PER_SOL = 1_000_000_000;

function getSolanaNetworkFeeSol(): number {
  const baseFeeLamports =
    config.solanaBaseFeeLamportsPerSignature *
    config.solanaSignaturesPerTx;

  const totalLamports =
    baseFeeLamports +
    config.solanaPriorityFeeLamportsPerTx;

  return totalLamports / LAMPORTS_PER_SOL;
}

function validateParams(p: Params): void {
  if (!isFinitePositive(p.sizeSol)) {
    throw new Error('Invalid sizeSol');
  }

  if (!isFinitePositive(p.concentrationWindowSec)) {
    throw new Error('Invalid concentrationWindowSec');
  }

  if (!Number.isFinite(p.concentrationMax) ||
      p.concentrationMax <= 0 ||
      p.concentrationMax > 1) {
    throw new Error('Invalid concentrationMax');
  }

  if (!Number.isInteger(p.buyCountMin) || p.buyCountMin < 0) {
    throw new Error('Invalid buyCountMin');
  }

  if (!Number.isInteger(p.buyCountMax) ||
      p.buyCountMax < p.buyCountMin) {
    throw new Error('Invalid buyCountMax');
  }

  if (!isFiniteNonNegative(p.countWindowStartSec) ||
      !isFiniteNonNegative(p.countWindowEndSec) ||
      p.countWindowEndSec < p.countWindowStartSec) {
    throw new Error('Invalid buy count time window');
  }

  if (!isFiniteNonNegative(p.entrySec) ||
      !isFiniteNonNegative(p.holdSec)) {
    throw new Error('Invalid entry/hold timing');
  }
}

// --------------------------------------------------
// Token sanitization
// --------------------------------------------------

function sanitizeToken(token: TokenData): TokenData | null {
  if (!token || typeof token !== 'object') return null;

  if (typeof token.mint !== 'string' || !token.mint.trim()) {
    return null;
  }

  if (!isFinitePositive(token.createdAt)) {
    return null;
  }

  if (!Array.isArray(token.trades)) {
    return null;
  }

  const seenSignatures = new Set<string>();
  const validTrades: Trade[] = [];

  for (const t of token.trades) {
    if (!t || typeof t !== 'object') continue;

    if (t.type !== 'buy' && t.type !== 'sell') continue;

    if (typeof t.wallet !== 'string' || !t.wallet.trim()) continue;

    if (!isFinitePositive(t.timestamp)) continue;
    if (t.timestamp < token.createdAt) continue;

    if (!isFinitePositive(t.solAmount)) continue;
    if (!isFinitePositive(t.tokenAmount)) continue;

    if (
      t.quoteAmount !== undefined &&
      !isFinitePositive(t.quoteAmount)
    ) {
      continue;
    }

    if (
      t.quoteCurrency !== undefined &&
      t.quoteCurrency !== config.quoteCurrency
    ) {
      continue;
    }

    if (
      t.signature !== undefined &&
      (typeof t.signature !== 'string' || !t.signature.trim())
    ) {
      continue;
    }

    if (t.signature) {
      if (seenSignatures.has(t.signature)) continue;
      seenSignatures.add(t.signature);
    }

    validTrades.push(t);
  }

  if (validTrades.length < 2) return null;

  validTrades.sort((a, b) => a.timestamp - b.timestamp);

  return {
    mint: token.mint,
    createdAt: token.createdAt,
    trades: validTrades,
  };
}

function sanitizeTokens(tokens: TokenData[]): TokenData[] {
  if (!Array.isArray(tokens)) {
    throw new Error('Invalid token dataset');
  }

  const result: TokenData[] = [];

  for (const token of tokens) {
    const clean = sanitizeToken(token);
    if (clean) result.push(clean);
  }

  return result;
}

validateConfig();

const train = sanitizeTokens(input.train);
const test = sanitizeTokens(input.test);

// --------------------------------------------------
// Diagnostics
// --------------------------------------------------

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

// --------------------------------------------------
// Price and execution
// --------------------------------------------------

function price(t: Trade): number {
  if (!isFinitePositive(t.solAmount) ||
      !isFinitePositive(t.tokenAmount)) {
    return NaN;
  }

  const result = t.solAmount / t.tokenAmount;

  return isFinitePositive(result) ? result : NaN;
}

function executionPrice(
  rawPrice: number,
  side: 'buy' | 'sell',
  sizeSol: number
): number {
  if (!isFinitePositive(rawPrice) ||
      !isFinitePositive(sizeSol)) {
    return NaN;
  }

  const bps =
    config.slippagePerSideBps +
    config.sizeImpactBpsPerSol * sizeSol;

  if (!Number.isFinite(bps) || bps < 0) {
    return NaN;
  }

  const slip = bps / 10000;

  if (side === 'sell' && slip >= 1) {
    return NaN;
  }

  const result = side === 'buy'
    ? rawPrice * (1 + slip)
    : rawPrice * (1 - slip);

  return isFinitePositive(result) ? result : NaN;
}

// --------------------------------------------------
// Signal
// --------------------------------------------------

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
    const next = (walletVolumes.get(t.wallet) ?? 0) + t.solAmount;

    if (!Number.isFinite(next)) {
      diagnostics.failedConcentration++;
      return false;
    }

    walletVolumes.set(t.wallet, next);
  }

  const totalVolume = [...walletVolumes.values()]
    .reduce((a, b) => a + b, 0);

  if (!isFinitePositive(totalVolume) || walletVolumes.size === 0) {
    diagnostics.failedConcentration++;
    return false;
  }

  const largestVolume = Math.max(...walletVolumes.values());
  const largestShare = largestVolume / totalVolume;

  if (!Number.isFinite(largestShare) ||
      largestShare > p.concentrationMax) {
    diagnostics.failedConcentration++;
    return false;
  }

  const countStart = start + p.countWindowStartSec;
  const countEnd = start + p.countWindowEndSec;

  if (!Number.isFinite(countStart) || !Number.isFinite(countEnd)) {
    diagnostics.failedBuyCount++;
    return false;
  }

  const buys = token.trades.filter(t =>
    t.type === 'buy' &&
    t.timestamp >= countStart &&
    t.timestamp <= countEnd
  ).length;

  if (buys < p.buyCountMin || buys > p.buyCountMax) {
    diagnostics.failedBuyCount++;
    return false;
  }

  diagnostics.passedSignal++;
  return true;
}

// --------------------------------------------------
// Find last known trade at or before exit time
// --------------------------------------------------

function findLastKnownTrade(
  trades: Trade[],
  entryTimestamp: number,
  exitTimestamp: number
): Trade | null {
  let result: Trade | null = null;

  for (const t of trades) {
    if (t.timestamp < entryTimestamp) continue;

    if (t.timestamp > exitTimestamp) {
      break;
    }

    result = t;
  }

  return result;
}

// --------------------------------------------------
// Simulation
// --------------------------------------------------

function simulateToken(
  token: TokenData,
  p: Params,
  diagnostics: Diagnostics
): number | null {
  if (!checkSignal(token, p, diagnostics)) {
    return null;
  }

  const entryTime = token.createdAt + p.entrySec;
  const latestEntryTime = entryTime + config.maxEntryDelaySec;

  if (!Number.isFinite(entryTime) ||
      !Number.isFinite(latestEntryTime)) {
    diagnostics.noEntry++;
    return null;
  }

  // Entry: first actual buy in the entry window.
  const entryTrade = token.trades.find(t =>
    t.type === 'buy' &&
    t.timestamp >= entryTime &&
    t.timestamp <= latestEntryTime
  );

  if (!entryTrade) {
    diagnostics.noEntry++;
    return null;
  }

  const rawBuyPrice = price(entryTrade);
  const buyPrice = executionPrice(rawBuyPrice, 'buy', p.sizeSol);

  if (!isFinitePositive(buyPrice)) {
    diagnostics.invalidPrice++;
    return null;
  }

  const tokenQty = p.sizeSol / buyPrice;

  if (!isFinitePositive(tokenQty)) {
    diagnostics.invalidPrice++;
    return null;
  }

  const fee = config.feePerSidePct / 100;
  const solanaNetworkFeeSol = getSolanaNetworkFeeSol();

  // Entry cost includes the order amount, protocol/service fee,
  // and Solana base + priority network fee.
  const entryCost =
    p.sizeSol * (1 + fee) +
    solanaNetworkFeeSol;

  if (!isFinitePositive(entryCost)) {
    diagnostics.invalidPrice++;
    return null;
  }

  // Exit at the exact target time.
  const exitTime = entryTrade.timestamp + p.holdSec;

  if (!Number.isFinite(exitTime)) {
    diagnostics.noExit++;
    return null;
  }

  // Use the last known trade at or before exitTime.
  // It can be either buy or sell.
  // Never use a trade that happened after exitTime.
  const exitTrade = findLastKnownTrade(
    token.trades,
    entryTrade.timestamp,
    exitTime
  );

  if (!exitTrade) {
    diagnostics.noExit++;
    return null;
  }

  const rawSellPrice = price(exitTrade);
  const sellPrice = executionPrice(rawSellPrice, 'sell', p.sizeSol);

  if (!isFinitePositive(sellPrice)) {
    diagnostics.invalidPrice++;
    return null;
  }

  const grossOut = tokenQty * sellPrice;

  if (!isFinitePositive(grossOut)) {
    diagnostics.invalidPrice++;
    return null;
  }

  // Exit proceeds are reduced by protocol/service fee and
  // the second Solana transaction's base + priority fee.
  const netOut =
    grossOut * (1 - fee) -
    solanaNetworkFeeSol;

  if (!isFinitePositive(netOut)) {
    diagnostics.invalidPrice++;
    return null;
  }

  const pnl = netOut - entryCost;

  if (!Number.isFinite(pnl)) {
    diagnostics.invalidPrice++;
    return null;
  }

  diagnostics.completed++;

  return pnl;
}

// --------------------------------------------------
// Metrics
// --------------------------------------------------

function calculateMetrics(
  pnls: number[],
  entryCostPerTradeSol: number
): Metrics {
  const validPnls = pnls.filter(Number.isFinite);

  const wins = validPnls.filter(x => x > 0);
  const losses = validPnls.filter(x => x < 0);

  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));

  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;

  for (const pnl of validPnls) {
    equity += pnl;

    if (!Number.isFinite(equity)) continue;

    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }

  const netPnlSol = validPnls.reduce((a, b) => a + b, 0);
  const invested = validPnls.length * entryCostPerTradeSol;

  return {
    trades: validPnls.length,
    wins: wins.length,
    losses: losses.length,
    winRate: validPnls.length
      ? wins.length / validPnls.length
      : 0,
    netPnlSol,
    roiPct: invested
      ? netPnlSol / invested * 100
      : 0,
    profitFactor: grossLoss
      ? grossWin / grossLoss
      : grossWin > 0 ? Infinity : 0,
    maxDrawdownPct: invested
      ? maxDrawdown / invested * 100
      : 0,
    avgPnlSol: validPnls.length
      ? netPnlSol / validPnls.length
      : 0,
  };
}

// --------------------------------------------------
// Evaluation
// --------------------------------------------------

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
    metrics: calculateMetrics(
      pnls,
      p.sizeSol * (1 + config.feePerSidePct / 100) +
        getSolanaNetworkFeeSol()
    ),
    diagnostics,
  };
}

function evaluateParams(p: Params): Evaluation {
  validateParams(p);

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

// --------------------------------------------------
// Worker message handler
// --------------------------------------------------

parentPort!.on('message', (task: Task) => {
  try {
    if (!task || !Array.isArray(task.params)) {
      throw new Error('Invalid worker task');
    }

    const results = task.params.map(evaluateParams);

    parentPort!.postMessage({
      id: task.id,
      results,
    });
  } catch (error) {
    parentPort!.postMessage({
      id: task?.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
