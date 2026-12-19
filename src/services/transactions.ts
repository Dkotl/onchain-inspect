const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const LAMPORTS_PER_SOL = 1_000_000_000;

const BUY_INSTRUCTIONS = [
  "buy",
  "buy_exact_sol_in",
  "buy_v2",
  "buy_exact_quote_in_v2",
];

const SELL_INSTRUCTIONS = ["sell", "sell_v2"];

export interface NormalizedTrade {
  type: "buy" | "sell";
  signature: string;
  wallet: string;
  timestamp: number;
  solAmount: number;
  quoteAmount: number;
  quoteCurrency: "SOL" | "USDC" | "UNKNOWN";
  tokenAmount: number;
}

export interface CollectTransactionsParams {
  mint: string;
  creationSignature: string;
  heliusApiKey: string;
  heliusRpcUrl: string;
  windowSeconds?: number;
  scanLimit?: number;
  timeoutMs?: number;
}

interface ScanTransaction {
  signature: string;
  slot?: number;
  blockTime?: number;
  timestamp?: number;
  transaction?: {
    parsed?: Record<string, any>;
    [key: string]: any;
  };
  parsed?: Record<string, any>;
  rawTransaction?: Record<string, any>;
  [key: string]: any;
}

interface ScanResponse {
  data?: ScanTransaction[];
  paginationToken?: string;
  scan?: {
    stoppedOn?: string;
    scannedTransactions?: number;
    matchedTransactions?: number;
  };
}

interface TokenBalance {
  mint?: string;
  owner?: string;
  uiTokenAmount?: {
    amount?: string;
    decimals?: number;
  };
}

async function heliusScan(params: {
  mint: string;
  startTime: number;
  endTime: number;
  heliusApiKey: string;
  scanLimit: number;
  timeoutMs: number;
}): Promise<ScanResponse> {
  const response = await fetch(
    `https://mainnet.helius-rpc.com/v1/parsed-events/scan?api-key=${params.heliusApiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        address: params.mint,
        match: {
          programs: [
            {
              programId: PUMP_PROGRAM_ID,
              instructions: [...BUY_INSTRUCTIONS, ...SELL_INSTRUCTIONS],
            },
          ],
        },
        time: {
          gte: params.startTime,
          lt: params.endTime,
        },
        limit: params.scanLimit,
        rawTransaction: "json",
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Helius Scan HTTP ${response.status}: ${await response.text()}`,
    );
  }

  return (await response.json()) as ScanResponse;
}

async function getCreationBlockTime(
  signature: string,
  heliusRpcUrl: string,
  timeoutMs: number,
): Promise<number> {
  const response = await fetch(heliusRpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [
        signature,
        {
          encoding: "json",
          commitment: "confirmed",
          maxSupportedTransactionVersion: 1,
        },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Helius RPC HTTP ${response.status}`);
  }

  const json = (await response.json()) as {
    error?: { message?: string };
    result?: { blockTime?: number | null };
  };

  if (json.error) {
    throw new Error(json.error.message ?? "Helius RPC error");
  }

  if (typeof json.result?.blockTime !== "number") {
    throw new Error("Не удалось получить blockTime создания токена");
  }

  return json.result.blockTime;
}

function asObject(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, any>)
    : null;
}

function getParsed(tx: ScanTransaction): Record<string, any> | null {
  return asObject(tx.transaction?.parsed) ?? asObject(tx.parsed);
}

function getRaw(tx: ScanTransaction): Record<string, any> | null {
  return (
    asObject(tx.rawTransaction) ??
    asObject(tx.transaction?.rawTransaction) ??
    asObject(tx.transaction)
  );
}

function getBlockTime(tx: ScanTransaction): number | null {
  const parsed = getParsed(tx);
  const raw = getRaw(tx);

  const value =
    tx.blockTime ??
    tx.timestamp ??
    parsed?.blockTime ??
    raw?.blockTime;

  return typeof value === "number" && Number.isFinite(value)
    ? value
    : null;
}

function getWallet(tx: ScanTransaction): string {
  const parsed = getParsed(tx);

  if (typeof parsed?.feePayer === "string") {
    return parsed.feePayer;
  }

  const keys = getRaw(tx)?.transaction?.message?.accountKeys;

  if (Array.isArray(keys) && keys.length > 0) {
    const first = keys[0];

    if (typeof first === "string") return first;
    if (typeof first?.pubkey === "string") return first.pubkey;
  }

  throw new Error("Не удалось определить кошелёк покупателя");
}

function getTradeType(tx: ScanTransaction): "buy" | "sell" {
  const parsed = getParsed(tx);
  const kind = parsed?.summary?.parsedData?.kind?.toLowerCase();

  if (kind === "buy" || kind === "sell") {
    return kind;
  }

  const raw = getRaw(tx);
  const names: string[] = [];

  function walk(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    const obj = asObject(value);
    if (!obj) return;

    for (const key of ["instructionName", "instruction_name", "name", "type"]) {
      if (typeof obj[key] === "string") {
        names.push(obj[key].toLowerCase());
      }
    }

    for (const child of Object.values(obj)) {
      if (child && typeof child === "object") walk(child);
    }
  }

  walk(tx);
  if (raw) walk(raw);

  if (names.some((name) => name.includes("sell"))) return "sell";
  if (names.some((name) => name.includes("buy"))) return "buy";

  const logs = raw?.meta?.logMessages;

  if (Array.isArray(logs)) {
    const joined = logs.join(" ").toLowerCase();

    if (/instruction:\s*sell(?:_v2)?\b/.test(joined)) return "sell";
    if (/instruction:\s*buy(?:_v2|_exact_sol_in|_exact_quote_in_v2)?\b/.test(joined)) {
      return "buy";
    }
  }

  throw new Error("Не удалось определить тип операции BUY/SELL");
}

function getBalances(
  raw: Record<string, any> | null,
  field: "preTokenBalances" | "postTokenBalances",
): TokenBalance[] {
  const result = raw?.meta?.[field];
  return Array.isArray(result) ? result : [];
}

function getDecimals(
  tx: ScanTransaction,
  mint: string,
  raw: Record<string, any> | null,
): number {
  const parsed = getParsed(tx);
  const transfer = parsed?.tokenTransfers?.find(
    (item: any) => item?.mint === mint,
  );

  if (typeof transfer?.decimals === "number") {
    return transfer.decimals;
  }

  for (const field of ["preTokenBalances", "postTokenBalances"] as const) {
    const item = getBalances(raw, field).find(
      (balance) => balance.mint === mint,
    );

    if (typeof item?.uiTokenAmount?.decimals === "number") {
      return item.uiTokenAmount.decimals;
    }
  }

  throw new Error("Не удалось определить decimals токена");
}

function resolveTradeParties(
  tx: ScanTransaction,
  mint: string,
  type: "buy" | "sell",
  decimals: number,
): { wallet: string; tokenAmount: number } {
  const parsed = getParsed(tx);
  const parsedData = parsed?.summary?.parsedData;

  if (parsedData) {
    const outAmt = Number(parsedData.actual_out_amount);
    const inAmt = Number(parsedData.in_amount);
    const trader =
      parsedData.user ??
      parsedData.trader ??
      parsedData.buyer ??
      parsedData.seller;

    if (type === "buy" && parsedData.output_mint === mint && outAmt > 0) {
      return {
        wallet: typeof trader === "string" ? trader : getWallet(tx),
        tokenAmount: outAmt / Math.pow(10, decimals),
      };
    }

    if (type === "sell" && parsedData.input_mint === mint && inAmt > 0) {
      return {
        wallet: typeof trader === "string" ? trader : getWallet(tx),
        tokenAmount: inAmt / Math.pow(10, decimals),
      };
    }
  }

  const raw = getRaw(tx);
  if (!raw) throw new Error("Нет raw transaction");

  const deltas = new Map<string, number>();

  for (const item of getBalances(raw, "preTokenBalances")) {
    if (item.mint !== mint || !item.owner) continue;
    deltas.set(
      item.owner,
      (deltas.get(item.owner) ?? 0) - Number(item.uiTokenAmount?.amount ?? 0),
    );
  }

  for (const item of getBalances(raw, "postTokenBalances")) {
    if (item.mint !== mint || !item.owner) continue;
    deltas.set(
      item.owner,
      (deltas.get(item.owner) ?? 0) + Number(item.uiTokenAmount?.amount ?? 0),
    );
  }

  const feePayer = getWallet(tx);
  const feePayerDelta = deltas.get(feePayer) ?? 0;

  if (feePayerDelta !== 0) {
    if (type === "buy" && feePayerDelta < 0) {
      throw new Error("Направление token balance не соответствует BUY");
    }
    if (type === "sell" && feePayerDelta > 0) {
      throw new Error("Направление token balance не соответствует SELL");
    }

    return {
      wallet: feePayer,
      tokenAmount: Math.abs(feePayerDelta) / Math.pow(10, decimals),
    };
  }

  for (const [owner, rawDelta] of deltas.entries()) {
    if (type === "buy" && rawDelta > 0) {
      return {
        wallet: owner,
        tokenAmount: rawDelta / Math.pow(10, decimals),
      };
    }
    if (type === "sell" && rawDelta < 0) {
      return {
        wallet: owner,
        tokenAmount: Math.abs(rawDelta) / Math.pow(10, decimals),
      };
    }
  }

  throw new Error("Нулевое изменение баланса токена");
}

function getSolDelta(
  raw: Record<string, any> | null,
  wallet: string,
): number {
  if (!raw) throw new Error("Нет raw transaction");

  const keys = raw.transaction?.message?.accountKeys;
  const pre = raw.meta?.preBalances;
  const post = raw.meta?.postBalances;

  if (!Array.isArray(keys) || !Array.isArray(pre) || !Array.isArray(post)) {
    throw new Error("Нет SOL balances в raw transaction");
  }

  const index = keys.findIndex(
    (key: any) =>
      (typeof key === "string" ? key : key?.pubkey) === wallet,
  );

  if (index < 0 || typeof pre[index] !== "number" || typeof post[index] !== "number") {
    throw new Error("Не удалось определить SOL balance кошелька");
  }

  const fee = Number(raw.meta?.fee ?? 0);

  return (post[index] - pre[index] + fee) / LAMPORTS_PER_SOL;
}

function getUsdcDelta(
  raw: Record<string, any> | null,
  wallet: string,
): number {
  if (!raw) throw new Error("Нет raw transaction");

  const amount = (field: "preTokenBalances" | "postTokenBalances") =>
    getBalances(raw, field)
      .filter((item) => item.mint === USDC_MINT && item.owner === wallet)
      .reduce(
        (sum, item) => sum + Number(item.uiTokenAmount?.amount ?? 0),
        0,
      );

  return (
    amount("postTokenBalances") - amount("preTokenBalances")
  ) / 1_000_000;
}

function normalizeTrade(
  tx: ScanTransaction,
  mint: string,
): NormalizedTrade {
  if (!tx.signature) {
    throw new Error("У операции отсутствует signature");
  }

  const type = getTradeType(tx);
  const timestamp = getBlockTime(tx);

  if (timestamp === null) {
    throw new Error("Нет blockTime");
  }

  const raw = getRaw(tx);
  const parsed = getParsed(tx);
  const parsedData = parsed?.summary?.parsedData;

  const decimals = getDecimals(tx, mint, raw);
  const { wallet, tokenAmount } = resolveTradeParties(tx, mint, type, decimals);

  let solAmount = 0;
  let quoteAmount = 0;
  let quoteCurrency: NormalizedTrade["quoteCurrency"] = "UNKNOWN";

  if (parsedData) {
    const inputAmount = Number(parsedData.in_amount);
    const outputAmount = Number(parsedData.actual_out_amount);

    if (
      Number.isFinite(inputAmount) &&
      Number.isFinite(outputAmount) &&
      inputAmount > 0 &&
      outputAmount > 0
    ) {
      if (type === "buy" && parsedData.output_mint === mint) {
        if (parsedData.input_mint === SOL_MINT) {
          solAmount = inputAmount / LAMPORTS_PER_SOL;
          quoteAmount = solAmount;
          quoteCurrency = "SOL";
        } else if (parsedData.input_mint === USDC_MINT) {
          quoteAmount = inputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      }

      if (type === "sell" && parsedData.input_mint === mint) {
        if (parsedData.output_mint === SOL_MINT) {
          solAmount = outputAmount / LAMPORTS_PER_SOL;
          quoteAmount = solAmount;
          quoteCurrency = "SOL";
        } else if (parsedData.output_mint === USDC_MINT) {
          quoteAmount = outputAmount / 1_000_000;
          quoteCurrency = "USDC";
        }
      }
    }
  }

  if (quoteCurrency === "UNKNOWN") {
    const usdcDelta = getUsdcDelta(raw, wallet);
    const solDelta = getSolDelta(raw, wallet);

    if (type === "buy" && usdcDelta < 0) {
      quoteAmount = Math.abs(usdcDelta);
      quoteCurrency = "USDC";
    } else if (type === "sell" && usdcDelta > 0) {
      quoteAmount = Math.abs(usdcDelta);
      quoteCurrency = "USDC";
    } else if (type === "buy" && solDelta < 0) {
      solAmount = Math.abs(solDelta);
      quoteAmount = solAmount;
      quoteCurrency = "SOL";
    } else if (type === "sell" && solDelta > 0) {
      solAmount = Math.abs(solDelta);
      quoteAmount = solAmount;
      quoteCurrency = "SOL";
    }
  }

  if (
    !Number.isFinite(solAmount) ||
    !Number.isFinite(tokenAmount) ||
    tokenAmount <= 0
  ) {
    throw new Error("Некорректные объёмы операции");
  }

  return {
    type,
    signature: tx.signature,
    wallet,
    timestamp,
    solAmount,
    quoteAmount,
    quoteCurrency,
    tokenAmount,
  };
}

export async function collectTokenTransactions(
  params: CollectTransactionsParams,
): Promise<{
  trades: NormalizedTrade[];
  creationTime: number;
}> {
  const {
    mint,
    creationSignature,
    heliusApiKey,
    heliusRpcUrl,
    windowSeconds = 5,
    scanLimit = 100,
    timeoutMs = 20_000,
  } = params;

  if (!mint) throw new Error("Не передан mint токена");
  if (!creationSignature) throw new Error("Не передана signature создания токена");
  if (!heliusApiKey) throw new Error("Не передан heliusApiKey");
  if (!heliusRpcUrl) throw new Error("Не передан heliusRpcUrl");

  const creationTime = await getCreationBlockTime(
    creationSignature,
    heliusRpcUrl,
    timeoutMs,
  );
  const endTime = creationTime + windowSeconds;

  const result = await heliusScan({
    mint,
    startTime: creationTime,
    endTime,
    heliusApiKey,
    scanLimit,
    timeoutMs,
  });

  if (result.paginationToken) {
    throw new Error("Helius вернул paginationToken: история неполная");
  }

  const stoppedOn = result.scan?.stoppedOn?.toLowerCase();

  if (
    stoppedOn &&
    ["budget", "deadline", "limit", "timeout"].some((value) =>
      stoppedOn.includes(value),
    )
  ) {
    throw new Error(`Helius остановил неполное сканирование: ${stoppedOn}`);
  }

  const transactions = result.data;

  if (!Array.isArray(transactions)) {
    throw new Error("Helius не вернул массив операций");
  }

  if (
    typeof result.scan?.scannedTransactions === "number" &&
    typeof result.scan?.matchedTransactions === "number" &&
    result.scan.scannedTransactions < result.scan.matchedTransactions
  ) {
    throw new Error("Некорректная статистика Helius Scan");
  }

  const trades: NormalizedTrade[] = [];
  const signatures = new Set<string>();

  for (const tx of transactions) {
    if (!tx.signature) {
      throw new Error("В ответе Helius есть операция без signature");
    }

    if (signatures.has(tx.signature)) continue;
    signatures.add(tx.signature);

    const timestamp = getBlockTime(tx);

    if (timestamp === null) {
      throw new Error(`Нет blockTime у операции ${tx.signature}`);
    }

    if (timestamp < creationTime || timestamp >= endTime) {
      continue;
    }

    trades.push(normalizeTrade(tx, mint));
  }

  return { trades, creationTime };
}
