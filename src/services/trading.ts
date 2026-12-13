import "dotenv/config";

import bs58 from "bs58";
import BN from "bn.js";

import {
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import { OnlinePumpSdk } from "@pump-fun/pump-sdk";

import { db } from "../database/db.js";

import {
  HELIUS_RPC_URL,
  HELIUS_WS_URL,
  WALLET_PRIVATE_KEY,
  BUY_AMOUNT_SOL,
  TAKE_PROFIT_PERCENT,
  STOP_LOSS_PERCENT,
  MAX_OPEN_POSITIONS,
  SLIPPAGE,
} from "../config.js";

const LAMPORTS_PER_SOL = 1_000_000_000;

if (!HELIUS_RPC_URL || !HELIUS_WS_URL) {
  throw new Error("Не указан HELIUS_API_KEY");
}

if (!WALLET_PRIVATE_KEY) {
  throw new Error("Не указан WALLET_PRIVATE_KEY");
}

const wallet = Keypair.fromSecretKey(
  bs58.decode(WALLET_PRIVATE_KEY),
);

const connection = new Connection(HELIUS_RPC_URL, {
  commitment: "confirmed",
  wsEndpoint: HELIUS_WS_URL,
});

const pumpSdk = new OnlinePumpSdk(connection);

interface Candidate {
  mint: string;
  name: string | null;
  symbol: string | null;
}

interface Position {
  mint: string;
  name: string | null;
  symbol: string | null;
  entry_sol: number;
  token_amount_raw: string;
  position_status: string;
  buy_signature: string | null;
  sell_signature: string | null;
}

const getCandidates = db.prepare(`
  SELECT mint, name, symbol
  FROM tokens
  WHERE
    security_status = 'passed'
    AND analytics_json IS NOT NULL
    AND strategy_checked_at IS NOT NULL
    AND position_status IS NULL
  ORDER BY received_at ASC
`);

const countPositions = db.prepare(`
  SELECT COUNT(*) AS count
  FROM tokens
  WHERE position_status IN ('buying', 'open', 'selling')
`);

const getOpenPositions = db.prepare(`
  SELECT
    mint,
    name,
    symbol,
    entry_sol,
    token_amount_raw,
    position_status,
    buy_signature,
    sell_signature
  FROM tokens
  WHERE position_status IN ('open', 'buying', 'selling')
`);

const reserveBuy = db.prepare(`
  UPDATE tokens
  SET
    position_status = 'buying',
    entry_sol = ?,
    buy_signature = NULL,
    sell_signature = NULL
  WHERE mint = ?
    AND position_status IS NULL
`);

const saveBuySignature = db.prepare(`
  UPDATE tokens
  SET buy_signature = ?
  WHERE mint = ?
    AND position_status = 'buying'
`);

const finishBuy = db.prepare(`
  UPDATE tokens
  SET
    position_status = 'open',
    entry_sol = ?,
    token_amount_raw = ?,
    opened_at = ?
  WHERE mint = ?
    AND position_status = 'buying'
`);

const resetBuy = db.prepare(`
  UPDATE tokens
  SET
    position_status = NULL,
    entry_sol = NULL,
    token_amount_raw = NULL,
    buy_signature = NULL
  WHERE mint = ?
    AND position_status = 'buying'
`);

const reserveSell = db.prepare(`
  UPDATE tokens
  SET position_status = 'selling'
  WHERE mint = ?
    AND position_status = 'open'
`);

const saveSellSignature = db.prepare(`
  UPDATE tokens
  SET sell_signature = ?
  WHERE mint = ?
    AND position_status = 'selling'
`);

const restorePosition = db.prepare(`
  UPDATE tokens
  SET position_status = 'open'
  WHERE mint = ?
    AND position_status = 'selling'
`);

const deleteSoldPosition = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
    AND position_status = 'selling'
`);

const updateRecoveredPosition = db.prepare(`
  UPDATE tokens
  SET
    position_status = 'open',
    entry_sol = ?,
    token_amount_raw = ?,
    opened_at = COALESCE(opened_at, ?)
  WHERE mint = ?
    AND position_status = 'buying'
`);

let active = false;
let processingCandidates = false;

const subscriptions = new Map<string, number>();
const checkingPositions = new Set<string>();

function toSol(lamports: BN): number {
  return lamports.toNumber() / LAMPORTS_PER_SOL;
}

async function sendInstructions(
  instructions: Awaited<
    ReturnType<OnlinePumpSdk["routedBuyInstructions"]>
  >,
  onSubmitted: (signature: string) => void,
): Promise<string> {
  if (instructions.length === 0) {
    throw new Error("Pump SDK не вернул инструкции");
  }

  const latestBlockhash = await connection.getLatestBlockhash(
    "confirmed",
  );

  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: latestBlockhash.blockhash,
    instructions,
  }).compileToV0Message();

  const transaction = new VersionedTransaction(message);

  transaction.sign([wallet]);

  const signature = await connection.sendTransaction(
    transaction,
    {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 3,
    },
  );

  // Сохраняем подпись сразу после отправки.
  // Если соединение оборвётся при подтверждении,
  // позиция останется в базе для восстановления.
  onSubmitted(signature);

  await connection.confirmTransaction(
    {
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    },
    "confirmed",
  );

  return signature;
}

async function buyToken(token: Candidate): Promise<void> {
  const reservation = reserveBuy.run(
    BUY_AMOUNT_SOL,
    token.mint,
  );

  if (reservation.changes === 0) {
    return;
  }

  console.log("\n🟢 BUY:", token.symbol ?? token.mint);
  console.log("Mint:", token.mint);
  console.log("Amount:", BUY_AMOUNT_SOL, "SOL");

  try {
    const balanceBefore = await pumpSdk.getTokenBalance(
      new PublicKey(token.mint),
      wallet.publicKey,
    );

    const instructions = await pumpSdk.routedBuyInstructions({
      mint: new PublicKey(token.mint),
      user: wallet.publicKey,
      quoteAmountIn: new BN(
        Math.round(BUY_AMOUNT_SOL * LAMPORTS_PER_SOL),
      ),
      slippage: SLIPPAGE,
    });

    const signature = await sendInstructions(
      instructions,
      (sig) => saveBuySignature.run(sig, token.mint),
    );

    const balanceAfter = await pumpSdk.getTokenBalance(
      new PublicKey(token.mint),
      wallet.publicKey,
    );

    const received = balanceAfter.sub(balanceBefore);

    if (received.lte(new BN(0))) {
      console.error(
        "⚠️ BUY подтверждён, но баланс токена не увеличился.",
        token.mint,
      );
      return;
    }

    finishBuy.run(
      BUY_AMOUNT_SOL,
      received.toString(),
      new Date().toISOString(),
      token.mint,
    );

    console.log("✅ BUY подтверждён");
    console.log("Signature:", signature);
    console.log("Tokens:", received.toString());

    subscribePosition(token.mint);
  } catch (error) {
    console.error(
      `❌ Ошибка BUY ${token.mint}:`,
      error instanceof Error ? error.message : error,
    );

    // Если транзакция ещё не была отправлена,
    // можно безопасно вернуть токен в очередь.
    const row = db.prepare(`
      SELECT buy_signature
      FROM tokens
      WHERE mint = ?
    `).get(token.mint) as { buy_signature: string | null } | undefined;

    if (!row?.buy_signature) {
      resetBuy.run(token.mint);
    } else {
      console.warn(
        "Покупка имеет сохранённую подпись. Оставляем buying для сверки.",
      );
    }
  }
}

async function getSellQuote(
  mint: PublicKey,
  amount: BN,
): Promise<BN> {
  const graduated = await pumpSdk.isGraduated(mint);

  if (graduated) {
    const quote = await pumpSdk.ammQuoteSell({
      mint,
      user: wallet.publicKey,
      baseAmountIn: amount,
    });

    return quote.solOut;
  }

  const quote = await pumpSdk.quoteSell({
    mint,
    user: wallet.publicKey,
    amount,
  });

  return quote.solOut;
}

async function sellPosition(position: Position): Promise<void> {
  const reservation = reserveSell.run(position.mint);

  if (reservation.changes === 0) {
    return;
  }

  console.log("\n🔴 SELL:", position.symbol ?? position.mint);

  try {
    const mint = new PublicKey(position.mint);

    const balance = await pumpSdk.getTokenBalance(
      mint,
      wallet.publicKey,
    );

    if (balance.lte(new BN(0))) {
      console.error(
        "⚠️ Баланс токена равен нулю. Строка остаётся в базе.",
        position.mint,
      );
      return;
    }

    const instructions = await pumpSdk.routedSellInstructions({
      mint,
      user: wallet.publicKey,
      baseAmountIn: balance,
      slippage: SLIPPAGE,
    });

    const signature = await sendInstructions(
      instructions,
      (sig) => saveSellSignature.run(sig, position.mint),
    );

    // Удаляем позицию только после подтверждения продажи.
    deleteSoldPosition.run(position.mint);

    unsubscribePosition(position.mint);

    console.log("✅ SELL подтверждён");
    console.log("Signature:", signature);
    console.log("Позиция удалена из базы");
  } catch (error) {
    console.error(
      `❌ Ошибка SELL ${position.mint}:`,
      error instanceof Error ? error.message : error,
    );

    // Не удаляем строку.
    // Не возвращаем selling в open автоматически:
    // транзакция могла попасть в сеть, но подтверждение потерялось.
    console.warn(
      "Позиция сохранена со статусом selling для последующей сверки.",
    );
  }
}

async function checkPosition(mintString: string): Promise<void> {
  if (!active || checkingPositions.has(mintString)) {
    return;
  }

  checkingPositions.add(mintString);

  try {
    const position = db.prepare(`
      SELECT
        mint,
        name,
        symbol,
        entry_sol,
        token_amount_raw,
        position_status,
        buy_signature,
        sell_signature
      FROM tokens
      WHERE mint = ?
        AND position_status = 'open'
    `).get(mintString) as Position | undefined;

    if (!position || !position.entry_sol) {
      return;
    }

    const mint = new PublicKey(mintString);

    const balance = await pumpSdk.getTokenBalance(
      mint,
      wallet.publicKey,
    );

    if (balance.lte(new BN(0))) {
      console.error(
        "⚠️ У открытой позиции отсутствует токен-баланс:",
        mintString,
      );
      return;
    }

    // Получаем котировку продажи всей позиции.
    // Это net SOL после торговых комиссий.
    const solOutLamports = await getSellQuote(mint, balance);
    const currentValueSol = toSol(solOutLamports);

    const pnlPercent =
      ((currentValueSol / position.entry_sol) - 1) * 100;

    console.log(
      `📊 ${position.symbol ?? mintString}: ` +
      `${pnlPercent.toFixed(2)}%`,
    );

    if (pnlPercent >= TAKE_PROFIT_PERCENT) {
      console.log("🎯 TAKE PROFIT:", mintString);
      await sellPosition(position);
      return;
    }

    if (pnlPercent <= -STOP_LOSS_PERCENT) {
      console.log("🛑 STOP LOSS:", mintString);
      await sellPosition(position);
    }
  } catch (error) {
    console.error(
      `Ошибка проверки позиции ${mintString}:`,
      error instanceof Error ? error.message : error,
    );
  } finally {
    checkingPositions.delete(mintString);
  }
}

function subscribePosition(mint: string): void {
  if (subscriptions.has(mint)) {
    return;
  }

  const publicKey = new PublicKey(mint);

  const subscriptionId = connection.onLogs(
    publicKey,
    () => {
      void checkPosition(mint);
    },
    "confirmed",
  );

  subscriptions.set(mint, subscriptionId);

  console.log("📡 Helius подписка:", mint);
}

function unsubscribePosition(mint: string): void {
  const subscriptionId = subscriptions.get(mint);

  if (subscriptionId === undefined) {
    return;
  }

  subscriptions.delete(mint);

  void connection.removeOnLogsListener(subscriptionId).catch((error) => {
    console.error("Ошибка удаления WebSocket подписки:", error);
  });
}

async function reconcilePendingPositions(): Promise<void> {
  const positions = getOpenPositions.all() as Position[];

  for (const position of positions) {
    if (position.position_status === "open") {
      subscribePosition(position.mint);
      continue;
    }

    const signature =
      position.position_status === "selling"
        ? position.sell_signature
        : position.buy_signature;

    if (!signature) {
      if (position.position_status === "buying") {
        const balance = await pumpSdk.getTokenBalance(
          new PublicKey(position.mint),
          wallet.publicKey,
        );

        if (balance.gt(new BN(0))) {
          updateRecoveredPosition.run(
            BUY_AMOUNT_SOL,
            balance.toString(),
            new Date().toISOString(),
            position.mint,
          );

          subscribePosition(position.mint);
        }
      }

      continue;
    }

    const statuses = await connection.getSignatureStatuses(
      [signature],
      { searchTransactionHistory: true },
    );

    const status = statuses.value[0];

    if (!status) {
      console.log(
        "⏳ Ожидаем результат транзакции:",
        position.mint,
      );
      continue;
    }

    if (status.err) {
      if (position.position_status === "selling") {
        restorePosition.run(position.mint);
        subscribePosition(position.mint);
      } else {
        resetBuy.run(position.mint);
      }

      continue;
    }

    if (
      status.confirmationStatus !== "confirmed" &&
      status.confirmationStatus !== "finalized"
    ) {
      continue;
    }

    if (position.position_status === "selling") {
      deleteSoldPosition.run(position.mint);
      unsubscribePosition(position.mint);
      console.log("✅ Восстановлено подтверждение SELL:", position.mint);
      continue;
    }

    const balance = await pumpSdk.getTokenBalance(
      new PublicKey(position.mint),
      wallet.publicKey,
    );

    if (balance.gt(new BN(0))) {
      updateRecoveredPosition.run(
        BUY_AMOUNT_SOL,
        balance.toString(),
        new Date().toISOString(),
        position.mint,
      );

      subscribePosition(position.mint);
      console.log("✅ Восстановлена позиция BUY:", position.mint);
    }
  }
}

export async function startTrading(): Promise<void> {
  if (active) {
    return;
  }

  active = true;

  console.log("\n🚀 ТОРГОВЛЯ ЗАПУЩЕНА");
  console.log("Wallet:", wallet.publicKey.toBase58());
  console.log("BUY:", BUY_AMOUNT_SOL, "SOL");
  console.log("TP:", TAKE_PROFIT_PERCENT, "%");
  console.log("SL:", STOP_LOSS_PERCENT, "%");
  console.log("Slippage:", SLIPPAGE * 100, "%");
  console.log("Max positions:", MAX_OPEN_POSITIONS);

  await reconcilePendingPositions();
}

export async function processTradeCandidates(): Promise<void> {
  if (!active || processingCandidates) {
    return;
  }

  processingCandidates = true;

  try {
    const positions = countPositions.get() as { count: number };

    let available = MAX_OPEN_POSITIONS - positions.count;

    if (available <= 0) {
      return;
    }

    const candidates = getCandidates.all() as Candidate[];

    for (const candidate of candidates) {
      if (!active || available <= 0) {
        break;
      }

      const current = countPositions.get() as { count: number };

      if (current.count >= MAX_OPEN_POSITIONS) {
        break;
      }

      await buyToken(candidate);

      available--;
    }
  } catch (error) {
    console.error(
      "Ошибка обработки торговых кандидатов:",
      error instanceof Error ? error.message : error,
    );
  } finally {
    processingCandidates = false;
  }
}

export function stopTrading(): void {
  active = false;

  for (const mint of subscriptions.keys()) {
    unsubscribePosition(mint);
  }

  console.log("🔴 Мониторинг торговых позиций остановлен");
}
