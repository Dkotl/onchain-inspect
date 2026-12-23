
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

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

type WorkerMessage = {
  id: number;
  results?: Evaluation[];
  error?: string;
};

const DB_PATH = process.argv[2] ?? './data/tokens.db';
const OUT_DIR = path.resolve('./optimizer-results');

const CONFIG = {
  trainFraction: 0.70,

  // Existing protocol/service fee model (not Solana network fee).
  feePerSidePct: 1.0,

  // Solana network fee per transaction:
  // base fee = 5,000 lamports per signature.
  solanaBaseFeeLamportsPerSignature: 5_000,
  solanaSignaturesPerTx: 1,

  // Priority fee varies by transaction/network congestion.
  // Set this to the observed/typical priority fee from your transactions.
  // 0 means no priority fee is modeled.
  solanaPriorityFeeLamportsPerTx: 0,

  slippagePerSideBps: 100,
  sizeImpactBpsPerSol: 250,

  maxEntryDelaySec: 0,
  quoteCurrency: 'SOL',

  creationTimeOnly: true,

  topResults: 100,

  // Размер пакета комбинаций для одного Worker.
  batchSize: 100,

  // По умолчанию оставляем одно ядро системе.
  // Можно переопределить через WORKERS=4.
  workers: Number(process.env.WORKERS ?? 0),
};


const GRID = {
  concentrationMax: [0.3, 0.40, 0.50, 0.60],
  concentrationWindowSec: [3, 5, 7, 10],

  buyCountMin: [0, 1, 2],
  buyCountMax: [ 5, 7, 10, 15],

  countWindowStartSec: [0, 1, 2],
  countWindowEndSec: [5, 7, 10, 15],

  entrySec: [5, 7, 10, 15],
  holdSec: [15, 30, 45, 60, 90, 120, 180],

  sizeSol: [0.05],
};


function safeJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0;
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

    const result: TokenData[] = [];

    for (const row of rows) {
      if (!row || typeof row.mint !== 'string' || !row.mint.trim()) {
        continue;
      }

      const meta = safeJson<any>(row.token_json, {});
      const raw = safeJson<unknown>(row.transactions_list, []);

      // Both fields are expected to contain Unix timestamps in seconds.
      const initDate = Number(row.init_date);
      const metaTimestamp = Number(meta?.timestamp);

      const createdAt = isFinitePositive(initDate)
        ? initDate
        : isFinitePositive(metaTimestamp)
          ? metaTimestamp
          : NaN;

      if (!isFinitePositive(createdAt) || !Array.isArray(raw)) {
        continue;
      }

      const seenSignatures = new Set<string>();
      const trades: Trade[] = [];

      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;

        const t = item as Record<string, unknown>;

        if (t.type !== 'buy' && t.type !== 'sell') continue;
        if (t.quoteCurrency !== CONFIG.quoteCurrency) continue;

        if (typeof t.wallet !== 'string' || !t.wallet.trim()) {
          continue;
        }

        const timestamp = Number(t.timestamp);
        const solAmount = Number(t.solAmount);
        const tokenAmount = Number(t.tokenAmount);

        if (!isFinitePositive(timestamp)) continue;
        if (timestamp < createdAt) continue;

        if (!isFinitePositive(solAmount)) continue;
        if (!isFinitePositive(tokenAmount)) continue;

        const quoteAmount = t.quoteAmount === undefined
          ? undefined
          : Number(t.quoteAmount);

        if (
          quoteAmount !== undefined &&
          !isFinitePositive(quoteAmount)
        ) {
          continue;
        }

        let signature: string | undefined;

        if (t.signature !== undefined) {
          if (
            typeof t.signature !== 'string' ||
            !t.signature.trim()
          ) {
            continue;
          }

          signature = t.signature;

          if (seenSignatures.has(signature)) {
            continue;
          }

          seenSignatures.add(signature);
        }

        trades.push({
          type: t.type,
          signature,
          wallet: t.wallet,
          timestamp,
          solAmount,
          quoteAmount,
          quoteCurrency: CONFIG.quoteCurrency,
          tokenAmount,
        });
      }

      trades.sort((a, b) => a.timestamp - b.timestamp);

      if (trades.length < 2) {
        continue;
      }

      result.push({
        mint: row.mint,
        createdAt,
        trades,
      });
    }

    return result;
  } finally {
    db.close();
  }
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

function getCpuCount(): number {
  return typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
}

function getWorkerCount(totalBatches: number): number {
  const cpuCount = getCpuCount();

  const requested = CONFIG.workers > 0
    ? Math.floor(CONFIG.workers)
    : Math.max(1, cpuCount - 1);

  return Math.max(1, Math.min(requested, totalBatches));
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '--:--:--';
  }

  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;

  return [
    String(h).padStart(2, '0'),
    String(m).padStart(2, '0'),
    String(sec).padStart(2, '0'),
  ].join(':');
}

// Красивый прогресс-бар.
function renderProgress(
  completed: number,
  total: number,
  startedAt: number,
  activeWorkers: number
): void {
  const elapsed = (Date.now() - startedAt) / 1000;

  const percent = total > 0
    ? Math.min(1, Math.max(0, completed / total))
    : 1;

  const speed = elapsed > 0
    ? completed / elapsed
    : 0;

  const remaining = Math.max(0, total - completed);

  const eta = speed > 0
    ? remaining / speed
    : 0;

  const width = 30;
  const filled = Math.round(width * percent);

  const bar =
    '█'.repeat(filled) +
    '░'.repeat(width - filled);

  const percentText = `${(percent * 100).toFixed(1)}%`;

  const completedText = completed.toLocaleString('en-US');
  const totalText = total.toLocaleString('en-US');

  const speedText = speed.toLocaleString('en-US', {
    maximumFractionDigits: 0,
  });

  const line =
    `  ${bar} ${percentText.padStart(5)} ` +
    `│ ${completedText} / ${totalText} ` +
    `│ ${speedText} combos/s ` +
    `│ Elapsed ${formatDuration(elapsed)} ` +
    `│ ETA ${formatDuration(eta)} ` +
    `│ Workers ${activeWorkers}`;

  // Очистить предыдущую строку и вывести новую.
  process.stdout.write(`\r\x1b[2K${line}`);
}

function csvEscape(value: unknown): string {
  const s = String(value ?? '');

  return /[",\n]/.test(s)
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

function makeBatches(
  params: Params[],
  batchSize: number
): Params[][] {
  const batches: Params[][] = [];

  for (let i = 0; i < params.length; i += batchSize) {
    batches.push(params.slice(i, i + batchSize));
  }

  return batches;
}

function runWorkerPool(
  train: TokenData[],
  test: TokenData[],
  batches: Params[][],
  workerCount: number
): Promise<Evaluation[]> {
  const workers: Worker[] = [];
  const results: Evaluation[] = [];

  let nextBatch = 0;
  let completed = 0;
  let activeWorkers = workerCount;
  let settled = false;

  const startedAt = Date.now();
  const total = batches.reduce((sum, batch) => sum + batch.length, 0);

  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;

      for (const worker of workers) {
        void worker.terminate();
      }

      reject(error);
    };

    const finish = () => {
      if (settled) return;
      settled = true;

      process.stdout.write('\n');

      Promise.all(workers.map(worker => worker.terminate()))
        .then(() => resolve(results))
        .catch(error => reject(error));
    };

    const dispatch = (worker: Worker) => {
      if (nextBatch >= batches.length) {
        activeWorkers--;
        renderProgress(completed, total, startedAt, activeWorkers);

        if (activeWorkers === 0) {
          finish();
        }

        return;
      }

      const id = nextBatch++;

      worker.postMessage({
        id,
        params: batches[id],
      });
    };

    try {
      for (let i = 0; i < workerCount; i++) {
        const worker = new Worker(
          new URL('./optimize.worker.ts', import.meta.url),
          {
            execArgv: ['--import', 'tsx'],
            workerData: {
              train,
              test,
              config: {
                feePerSidePct: CONFIG.feePerSidePct,
                solanaBaseFeeLamportsPerSignature: CONFIG.solanaBaseFeeLamportsPerSignature,
                solanaSignaturesPerTx: CONFIG.solanaSignaturesPerTx,
                solanaPriorityFeeLamportsPerTx: CONFIG.solanaPriorityFeeLamportsPerTx,
                slippagePerSideBps: CONFIG.slippagePerSideBps,
                sizeImpactBpsPerSol: CONFIG.sizeImpactBpsPerSol,
                maxEntryDelaySec: CONFIG.maxEntryDelaySec,
                quoteCurrency: CONFIG.quoteCurrency,
              },
            },
          }
        );

        workers.push(worker);

        worker.on('message', (message: WorkerMessage) => {
          if (message.error) {
            fail(new Error(`Worker error: ${message.error}`));
            return;
          }

          if (!message.results) {
            fail(new Error('Worker returned an empty result.'));
            return;
          }

          results.push(...message.results);
          completed += message.results.length;

          renderProgress(
            completed,
            total,
            startedAt,
            activeWorkers
          );

          dispatch(worker);
        });

       worker.on('error', error => {
  fail(
    error instanceof Error
      ? error
      : new Error(String(error))
  );
});
        worker.on('exit', code => {
          if (code !== 0 && !settled) {
            fail(new Error(`Worker stopped with exit code ${code}`));
          }
        });
      }

      // Запускаем первую задачу каждому Worker.
      for (const worker of workers) {
        dispatch(worker);
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function main() {
  const loadStartedAt = Date.now();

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
  console.log(`Protocol/service fee: ${CONFIG.feePerSidePct}% per side.`);
  console.log(
    `Solana network fee per tx: base ${CONFIG.solanaBaseFeeLamportsPerSignature} lamports x ${CONFIG.solanaSignaturesPerTx} signature(s) + priority ${CONFIG.solanaPriorityFeeLamportsPerTx} lamports.`
  );
  console.log(`Slippage: ${CONFIG.slippagePerSideBps} bps per side + size impact.`);

  const cpuCount = getCpuCount();

  const allParams = [...combinations<Params>(GRID as any)]
    .filter(p =>
      p.countWindowEndSec > p.countWindowStartSec &&
      p.buyCountMax >= p.buyCountMin &&
      p.concentrationWindowSec > 0
    );

  const batches = makeBatches(allParams, CONFIG.batchSize);
  const workerCount = getWorkerCount(batches.length);

  console.log(`CPU available: ${cpuCount}`);
  console.log(`Workers: ${workerCount}`);
  console.log(`Batch size: ${CONFIG.batchSize}`);
  console.log(`Combinations: ${allParams.length.toLocaleString()}`);
  console.log(`Batches: ${batches.length.toLocaleString()}`);
  console.log(`Data loaded in: ${((Date.now() - loadStartedAt) / 1000).toFixed(1)} sec`);
  console.log('');

  const results = await runWorkerPool(
    train,
    test,
    batches,
    workerCount
  );

  console.log('Sorting results...');

  results.sort((a, b) =>
    b.train.netPnlSol - a.train.netPnlSol ||
    b.train.trades - a.train.trades ||
    a.train.maxDrawdownPct - b.train.maxDrawdownPct
  );

  const top = results.slice(0, CONFIG.topResults);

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

  const baselineResult = results.find(
    r => JSON.stringify(r.params) === JSON.stringify(baseline)
  );

  const diagnosticReport = {
    baselineParams: baseline,
    train: baselineResult
      ? {
          metrics: baselineResult.train,
          diagnostics: baselineResult.trainDiagnostics,
        }
      : null,
    test: baselineResult
      ? {
          metrics: baselineResult.test,
          diagnostics: baselineResult.testDiagnostics,
        }
      : null,
    bestTrain: top[0] ?? null,
    totalTokens: tokens.length,
    trainTokens: train.length,
    testTokens: test.length,
    totalCombinations: results.length,
    cpuCount,
    workerCount,
    batchSize: CONFIG.batchSize,
  };

  fs.writeFileSync(
    path.join(OUT_DIR, 'diagnostics.json'),
    JSON.stringify(diagnosticReport, null, 2)
  );

  console.log('');
  console.log('Optimization complete.');
  console.log(`Results: ${path.join(OUT_DIR, 'top-results.csv')}`);
  console.log(`Diagnostics: ${path.join(OUT_DIR, 'diagnostics.json')}`);
  console.log(`Total results: ${results.length.toLocaleString()}`);
}

main().catch(error => {
  console.error('\nOptimization failed:', error);
  process.exitCode = 1;
});
