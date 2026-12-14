
import "dotenv/config";

import BN from "bn.js";
import bs58 from "bs58";

import {
  Commitment,
  Connection,
  Finality,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import {
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
  OnlinePumpSdk,
  PUMP_SDK,
} from "@pump-fun/pump-sdk";

import {
  getAccount,
  getAssociatedTokenAddress,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

import { db } from "../database/db.js";

import {
  BUY_AMOUNT_SOL,
  HELIUS_RPC_URL,
  HELIUS_WS_URL,
  MAX_OPEN_POSITIONS,
  SLIPPAGE,
  WALLET_PRIVATE_KEY,
} from "../config.js";

// ======================================================
// CONFIG
// ======================================================

const LAMPORTS_PER_SOL = 1_000_000_000;

const COMMITMENT: Commitment = "confirmed";
const FINALIZED: Finality = "finalized";

const RECONCILE_INTERVAL_MS = 30_000;
const HOLD_TIME_MS = 30_000;
const SELL_RETRY_INTERVAL_MS = 10_000;

const STATUS_POLL_INTERVAL_MS = 1_000;

const SELL_DUST_AMOUNT = new BN(1);

if (!HELIUS_RPC_URL || !HELIUS_WS_URL) {
  throw new Error("Не указан HELIUS_API_KEY");
}

if (!WALLET_PRIVATE_KEY) {
  throw new Error("Не указан WALLET_PRIVATE_KEY");
}

const wallet = Keypair.fromSecretKey(bs58.decode(WALLET_PRIVATE_KEY));

const connection = new Connection(HELIUS_RPC_URL, {
  commitment: COMMITMENT,
  wsEndpoint: HELIUS_WS_URL,
});

const pumpSdk = new OnlinePumpSdk(connection);

// ======================================================
// TYPES
// ======================================================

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
  token_amount_raw: string | null;
  position_status: string;
  buy_signature: string | null;
  sell_signature: string | null;
  opened_at: string | null;
}

interface SubmittedTransaction {
  signature: string;
  blockhash: string;
  lastValidBlockHeight: number;
}

// ======================================================
// STATE
// ======================================================

let active = false;
let processingCandidates = false;
let reconciling = false;

let reconcileTimer: ReturnType<typeof setInterval> | null = null;

const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();

// ======================================================
// SLIPPAGE
// ======================================================

function getSlippageFraction(): number {
  const fraction = SLIPPAGE > 1 ? SLIPPAGE / 100 : SLIPPAGE;

  if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) {
    throw new Error(`Некорректный SLIPPAGE: ${SLIPPAGE}`);
  }

  return fraction;
}

function getSdkSlippage(): number {
  return getSlippageFraction() * 100;
}

// ======================================================
// DATABASE
// ======================================================

const getCandidates = db.prepare(`
  SELECT mint, name, symbol
  FROM tokens
  WHERE security_status = 'passed'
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

const getPositions = db.prepare(`
  SELECT
    mint,
    name,
    symbol,
    entry_sol,
    token_amount_raw,
    position_status,
    buy_signature,
    sell_signature,
    opened_at
  FROM tokens
  WHERE position_status IN ('open', 'buying', 'selling')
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
    sell_signature,
    opened_at
  FROM tokens
  WHERE position_status = 'open'
`);

const getOpenPositionByMint = db.prepare(`
  SELECT
    mint,
    name,
    symbol,
    entry_sol,
    token_amount_raw,
    position_status,
    buy_signature,
    sell_signature,
    opened_at
  FROM tokens
  WHERE mint = ?
    AND position_status = 'open'
`);

const reserveBuy = db.prepare(`
  UPDATE tokens
  SET position_status = 'buying',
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

const clearBuySignature = db.prepare(`
  UPDATE tokens
  SET buy_signature = NULL
  WHERE mint = ?
    AND position_status = 'buying'
`);

const deleteFailedBuy = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
    AND position_status = 'buying'
`);

const finishBuy = db.prepare(`
  UPDATE tokens
  SET position_status = 'open',
      entry_sol = ?,
      token_amount_raw = ?,
      opened_at = ?
  WHERE mint = ?
    AND position_status = 'buying'
`);

const resetBuy = db.prepare(`
  UPDATE tokens
  SET position_status = NULL,
      entry_sol = NULL,
      token_amount_raw = NULL,
      buy_signature = NULL,
      sell_signature = NULL,
      opened_at = NULL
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
  SET position_status = 'open',
      sell_signature = NULL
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
  SET position_status = 'open',
      entry_sol = ?,
      token_amount_raw = ?,
      opened_at = COALESCE(opened_at, ?)
  WHERE mint = ?
    AND position_status = 'buying'
`);

// ======================================================
// HELPERS
// ======================================================

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toSol(value: BN): number {
  return value.toNumber() / LAMPORTS_PER_SOL;
}

function toBN(value: bigint | string): BN {
  return new BN(value.toString());
}

async function getTokenProgram(mint: PublicKey): Promise<PublicKey> {
  const info = await connection.getAccountInfo(mint, COMMITMENT);

  if (!info) {
    throw new Error(`Mint не найден: ${mint.toBase58()}`);
  }

  if (
    !info.owner.equals(TOKEN_PROGRAM_ID) &&
    !info.owner.equals(TOKEN_2022_PROGRAM_ID)
  ) {
    throw new Error("Неизвестная token program");
  }

  return info.owner;
}

async function getTokenBalance(
  mint: PublicKey,
  commitment: Commitment = COMMITMENT,
): Promise<BN> {
  const mintInfo = await connection.getAccountInfo(mint, commitment);

  if (!mintInfo) {
    throw new Error(`Mint не найден: ${mint.toBase58()}`);
  }

  const tokenProgram = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;

  const ata = await getAssociatedTokenAddress(
    mint,
    wallet.publicKey,
    false,
    tokenProgram,
  );

  const accountInfo = await connection.getAccountInfo(ata, commitment);

  if (!accountInfo) {
    return new BN(0);
  }

  const account = await getAccount(
    connection,
    ata,
    commitment,
    tokenProgram,
  );

  return toBN(account.amount);
}

function isPumpOverflow6024(error: unknown): boolean {
  const err = error as {
    message?: string;
    logs?: string[];
  };

  const message = [
    error instanceof Error ? error.message : String(error),
    err?.message ?? "",
    ...(Array.isArray(err?.logs) ? err.logs : []),
  ].join("\n");

  return (
    message.includes("0x1788") ||
    message.includes("Error Number: 6024") ||
    message.includes("Error Code: Overflow")
  );
}

// ======================================================
// TRANSACTION CONFIRMATION
// ======================================================

class TransactionConfirmationError extends Error {
  constructor(
    message: string,
    public readonly signature: string,
    public readonly lastValidBlockHeight: number,
  ) {
    super(message);
    this.name = "TransactionConfirmationError";
  }
}

class TransactionExecutionError extends Error {
  constructor(
    message: string,
    public readonly signature: string,
  ) {
    super(message);
    this.name = "TransactionExecutionError";
  }
}

/**
 * Проверяет подпись через status API и историю транзакций.
 *
 * null не считается доказательством неисполнения.
 */
async function getTransactionResult(
  signature: string,
): Promise<"confirmed" | "failed" | "unknown"> {
  const statusResult = await connection.getSignatureStatuses(
    [signature],
    { searchTransactionHistory: true },
  );

  const status = statusResult.value[0];

  if (status) {
    if (status.err) {
      return "failed";
    }

    if (
      status.confirmationStatus === "confirmed" ||
      status.confirmationStatus === "finalized"
    ) {
      return "confirmed";
    }
  }

  // Дополнительная проверка истории транзакций.
  const transaction = await connection.getTransaction(signature, {
    commitment: FINALIZED,
    maxSupportedTransactionVersion: 0,
  });

  if (transaction) {
    if (transaction.meta?.err) {
      return "failed";
    }

    return "confirmed";
  }

  return "unknown";
}

/**
 * Ждём confirmed.
 *
 * Не ждём finalized в sendInstructions:
 * финальную сверку выполняет reconcilePendingPositions.
 *
 * Если blockhash истёк, сначала проверяем подпись.
 */
async function waitForTransaction(
  submitted: SubmittedTransaction,
): Promise<void> {
  while (true) {
    const result = await getTransactionResult(submitted.signature);

    if (result === "confirmed") {
      return;
    }

    if (result === "failed") {
      throw new TransactionExecutionError(
        `Транзакция завершилась ошибкой: ${submitted.signature}`,
        submitted.signature,
      );
    }

    const currentBlockHeight = await connection.getBlockHeight(COMMITMENT);

    if (currentBlockHeight > submitted.lastValidBlockHeight) {
      // После истечения blockhash ещё раз проверяем историю.
      const finalResult = await getTransactionResult(submitted.signature);

      if (finalResult === "confirmed") {
        return;
      }

      if (finalResult === "failed") {
        throw new TransactionExecutionError(
          `Транзакция завершилась ошибкой: ${submitted.signature}`,
          submitted.signature,
        );
      }

      throw new TransactionConfirmationError(
        `Blockhash истёк. Результат транзакции пока неизвестен: ${submitted.signature}`,
        submitted.signature,
        submitted.lastValidBlockHeight,
      );
    }

    await delay(STATUS_POLL_INTERVAL_MS);
  }
}

async function sendInstructions(
  instructions: TransactionInstruction[],
  onSubmitted: (signature: string) => void,
): Promise<string> {
  if (!instructions.length) {
    throw new Error("Pump SDK не вернул инструкции");
  }

  const latest = await connection.getLatestBlockhash(COMMITMENT);

  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: latest.blockhash,
    instructions,
  }).compileToV0Message();

  const tx = new VersionedTransaction(message);

  tx.sign([wallet]);

  const signature = await connection.sendTransaction(tx, {
    skipPreflight: false,
    preflightCommitment: COMMITMENT,
    maxRetries: 3,
  });

  // Сохраняем подпись сразу после отправки.
  onSubmitted(signature);

  console.log("📨 Транзакция отправлена:", signature);

  const submitted: SubmittedTransaction = {
    signature,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };

  await waitForTransaction(submitted);

  console.log("✅ Транзакция получила статус confirmed:", signature);

  return signature;
}

// ======================================================
// LOCAL EXIT TIMERS
// ======================================================

function clearExitTimer(mint: string): void {
  const timer = exitTimers.get(mint);

  if (timer) clearTimeout(timer);

  exitTimers.delete(mint);
}

function schedulePositionExit(
  position: Position,
  delayOverrideMs?: number,
): void {
  if (!active || position.position_status !== "open") return;

  clearExitTimer(position.mint);

  if (!position.opened_at) {
    console.warn(`⚠️ Нет opened_at у ${position.mint}; таймер не установлен.`);
    return;
  }

  const openedAt = Date.parse(position.opened_at);

  if (!Number.isFinite(openedAt)) {
    console.warn(
      `⚠️ Некорректный opened_at у ${position.mint}: ${position.opened_at}`,
    );
    return;
  }

  const remainingMs =
    delayOverrideMs ?? Math.max(0, HOLD_TIME_MS - (Date.now() - openedAt));

  console.log(
    `⏱ ${position.symbol ?? position.mint}: выход через ${Math.ceil(remainingMs / 1000)} сек.`,
  );

  const timer = setTimeout(() => {
    exitTimers.delete(position.mint);

    if (!active) return;

    const current = getOpenPositionByMint.get(position.mint) as
      | Position
      | undefined;

    if (!current) return;

    console.log(
      `⏰ Время удержания истекло: ${current.symbol ?? current.mint}`,
    );

    void sellPosition(current);
  }, remainingMs);

  exitTimers.set(position.mint, timer);
}

function scheduleAllOpenPositions(): void {
  const positions = getOpenPositions.all() as Position[];

  for (const position of positions) {
    schedulePositionExit(position);
  }
}

// ======================================================
// BUY
// ======================================================

async function buyToken(token: Candidate): Promise<void> {
  const reservation = reserveBuy.run(BUY_AMOUNT_SOL, token.mint);

  if (!reservation.changes) return;

  console.log(`\n🟢 BUY ${token.symbol ?? token.mint}`);

  const mint = new PublicKey(token.mint);

  let before: BN;

  try {
    before = await getTokenBalance(mint, FINALIZED);
  } catch (error) {
    console.error(
      `❌ Не удалось получить исходный баланс ${token.mint}:`,
      error instanceof Error ? error.message : error,
    );

    resetBuy.run(token.mint);
    return;
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const tokenProgram = await getTokenProgram(mint);

      const [global, feeConfig, state] = await Promise.all([
        pumpSdk.fetchGlobal(),
        pumpSdk.fetchFeeConfig(),
        pumpSdk.fetchBuyState(mint, wallet.publicKey, tokenProgram),
      ]);

      if (state.bondingCurve.complete) {
        throw new Error(
          "Токен уже мигрировал с bonding curve. Покупка пропущена.",
        );
      }

      const solAmount = new BN(
        Math.round(BUY_AMOUNT_SOL * LAMPORTS_PER_SOL),
      );

      const amount = getBuyTokenAmountFromSolAmount({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: solAmount,
        quoteMint: NATIVE_MINT,
      });

      const instructions = await PUMP_SDK.buyV2Instructions({
        global,
        bondingCurveAccountInfo: state.bondingCurveAccountInfo,
        bondingCurve: state.bondingCurve,
        associatedUserAccountInfo: state.associatedUserAccountInfo,
        mint,
        user: wallet.publicKey,
        amount,
        quoteAmount: solAmount,
        slippage: getSdkSlippage(),
        tokenProgram,
      });

      const signature = await sendInstructions(instructions, (sig) => {
        saveBuySignature.run(sig, token.mint);
      });

      const after = await getTokenBalance(mint, FINALIZED);
      const received = after.sub(before);

      if (received.lte(new BN(0))) {
        console.warn(
          "BUY confirmed, но finalized баланс пока не изменился. Оставляем buying для сверки.",
        );
        return;
      }

      const openedAt = new Date().toISOString();

      finishBuy.run(
        BUY_AMOUNT_SOL,
        received.toString(),
        openedAt,
        token.mint,
      );

      const openedPosition = getOpenPositionByMint.get(token.mint) as
        | Position
        | undefined;

      if (openedPosition) schedulePositionExit(openedPosition);

      console.log("✅ BUY подтверждён:", signature);
      console.log("Получено токенов:", received.toString());

      return;
    } catch (error) {
      console.error(
        `❌ BUY ${token.mint}, попытка ${attempt}/2:`,
        error instanceof Error ? error.message : error,
      );

      const row = db
        .prepare("SELECT buy_signature FROM tokens WHERE mint = ?")
        .get(token.mint) as { buy_signature: string | null } | undefined;

      const signature = row?.buy_signature ?? null;

      let definitelyNotExecuted = !signature;

      if (signature) {
        try {
          const result = await getTransactionResult(signature);

          if (result === "failed") {
            definitelyNotExecuted = true;
          } else if (result === "confirmed") {
            const currentBalance = await getTokenBalance(mint, FINALIZED);
            const received = currentBalance.sub(before);

            if (received.gt(new BN(0))) {
              const openedAt = new Date().toISOString();

              finishBuy.run(
                BUY_AMOUNT_SOL,
                received.toString(),
                openedAt,
                token.mint,
              );

              const openedPosition = getOpenPositionByMint.get(token.mint) as
                | Position
                | undefined;

              if (openedPosition) schedulePositionExit(openedPosition);

              console.log("✅ BUY исполнен; позиция восстановлена:", signature);
              return;
            }

            console.warn(
              "BUY confirmed, но баланс пока не изменился. Повтор запрещён.",
            );
            return;
          } else {
            console.warn(
              "BUY: результат подписи неизвестен. Повтор запрещён.",
            );
            return;
          }
        } catch (verificationError) {
          console.error(
            "Не удалось проверить BUY; повтор не выполняется:",
            verificationError instanceof Error
              ? verificationError.message
              : verificationError,
          );
          return;
        }
      }

      if (!definitelyNotExecuted) {
        return;
      }

      if (attempt === 1) {
        clearBuySignature.run(token.mint);

        console.warn(
          "Первая покупка точно не исполнена. Выполняем единственный повтор BUY.",
        );

        continue;
      }

      deleteFailedBuy.run(token.mint);
      clearExitTimer(token.mint);

      console.error(
        `❌ Обе попытки BUY не исполнены. Токен ${token.mint} удалён из базы.`,
      );

      return;
    }
  }
}

// ======================================================
// SELL
// ======================================================

async function sellPosition(position: Position): Promise<void> {
  if (!reserveSell.run(position.mint).changes) {
    return;
  }

  console.log(`\n🔴 TIME EXIT ${position.symbol ?? position.mint}`);

  let submittedSignature: string | null = null;

  try {
    const mint = new PublicKey(position.mint);
    const tokenProgram = await getTokenProgram(mint);

    const initialBalance = await getTokenBalance(mint);

    if (initialBalance.lte(new BN(0))) {
      throw new Error(
        "Баланс токена равен нулю. Позиция оставлена для сверки.",
      );
    }

    const executeSell = async (amount: BN): Promise<string> => {
      const [global, feeConfig, state] = await Promise.all([
        pumpSdk.fetchGlobal(),
        pumpSdk.fetchFeeConfig(),
        pumpSdk.fetchSellState(mint, wallet.publicKey, tokenProgram),
      ]);

      if (state.bondingCurve.complete) {
        throw new Error(
          "Bonding curve завершена. Продажа через Pump bonding curve невозможна.",
        );
      }

      const solAmount = getSellSolAmountFromTokenAmount({
        global,
        feeConfig,
        mintSupply: state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount,
      });

      console.log("Расчётный выход SOL:", toSol(solAmount));
      console.log("Минимальный выход SOL: без ограничения");
      console.log("Продаём токенов:", amount.toString());

      const instructions = await PUMP_SDK.sellV2Instructions({
        global,
        bondingCurveAccountInfo: state.bondingCurveAccountInfo,
        bondingCurve: state.bondingCurve,
        mint,
        user: wallet.publicKey,
        amount,
        quoteAmount: solAmount,
        slippage: 100,
        tokenProgram,
      });

      return await sendInstructions(instructions, (signature) => {
        submittedSignature = signature;
        saveSellSignature.run(signature, position.mint);
      });
    };

    let signature: string;

    // Первая попытка: полный баланс.
    try {
      signature = await executeSell(initialBalance);
    } catch (firstError) {
      // Если транзакция отправлена, повтор запрещён.
      if (submittedSignature !== null) {
        throw firstError;
      }

      // Только 6024 допускает повтор с balance - 1.
      if (!isPumpOverflow6024(firstError)) {
        throw firstError;
      }

      console.warn(
        "⚠️ Pump вернул Overflow 6024 при продаже полного баланса.",
      );

      const freshBalance = await getTokenBalance(mint);

      if (freshBalance.lte(SELL_DUST_AMOUNT)) {
        throw new Error(
          `Недостаточно токенов для повторной продажи. Баланс: ${freshBalance.toString()}`,
        );
      }

      const amountToSell = freshBalance.sub(SELL_DUST_AMOUNT);

      console.log("Баланс перед повтором:", freshBalance.toString());
      console.log("Оставляем токенов:", SELL_DUST_AMOUNT.toString());
      console.log("Повторная продажа:", amountToSell.toString());

      signature = await executeSell(amountToSell);
    }

    // Подпись уже получила confirmed.
    // Ждём finalized баланс, не отправляя новую транзакцию.
    const balanceAfter = await getTokenBalance(mint, FINALIZED);

    if (balanceAfter.gt(SELL_DUST_AMOUNT)) {
      console.warn(
        "SELL confirmed, но finalized баланс ещё содержит токены. Оставляем selling для сверки.",
        balanceAfter.toString(),
      );
      return;
    }

    deleteSoldPosition.run(position.mint);
    clearExitTimer(position.mint);

    console.log("✅ SELL завершён:", signature);
    console.log("Остаток токенов:", balanceAfter.toString());
    console.log("Позиция удалена из БД.");
  } catch (error) {
    console.error(
      `❌ SELL ${position.mint}:`,
      error instanceof Error ? error.message : error,
    );

    const row = db
      .prepare("SELECT sell_signature FROM tokens WHERE mint = ?")
      .get(position.mint) as { sell_signature: string | null } | undefined;

    if (!row?.sell_signature && submittedSignature === null) {
      // Подпись не создавалась: транзакция не была отправлена.
      restorePosition.run(position.mint);

      const restored = getOpenPositionByMint.get(position.mint) as
        | Position
        | undefined;

      if (restored) {
        schedulePositionExit(restored, SELL_RETRY_INTERVAL_MS);
      }

      console.warn(
        "SELL не отправлен. Позиция возвращена в open.",
      );
    } else {
      // Подпись существует: никакого повторного SELL.
      console.warn(
        "Подпись SELL сохранена. Позиция остаётся selling до достоверной сверки.",
      );
    }
  }
}

// ======================================================
// RECONCILIATION
// ======================================================

async function reconcilePendingPositions(): Promise<void> {
  if (reconciling || !active) return;

  reconciling = true;

  try {
    const positions = getPositions.all() as Position[];

    for (const position of positions) {
      if (!active) break;

      if (position.position_status === "open") {
        continue;
      }

      try {
        const isSelling = position.position_status === "selling";

        const signature = isSelling
          ? position.sell_signature
          : position.buy_signature;

        if (!signature) {
          if (isSelling) {
            restorePosition.run(position.mint);

            const restored = getOpenPositionByMint.get(position.mint) as
              | Position
              | undefined;

            if (restored) {
              schedulePositionExit(restored, SELL_RETRY_INTERVAL_MS);
            }

            console.warn(
              "SELL без подписи. Позиция возвращена в open:",
              position.mint,
            );
          } else {
            const balance = await getTokenBalance(
              new PublicKey(position.mint),
              FINALIZED,
            );

            if (balance.gt(new BN(0))) {
              updateRecoveredPosition.run(
                BUY_AMOUNT_SOL,
                balance.toString(),
                new Date().toISOString(),
                position.mint,
              );

              const recovered = getOpenPositionByMint.get(position.mint) as
                | Position
                | undefined;

              if (recovered) schedulePositionExit(recovered);

              console.log("✅ BUY восстановлен по балансу:", position.mint);
            } else {
              resetBuy.run(position.mint);
            }
          }

          continue;
        }

        const result = await getTransactionResult(signature);

        // Результат неизвестен: оставляем позицию в прежнем статусе.
        // В частности, selling не переводим в open.
        if (result === "unknown") {
          console.warn(
            `⏳ Подпись пока не найдена в истории RPC; оставляем ${position.position_status}:`,
            signature,
          );
          continue;
        }

        if (result === "failed") {
          console.error(
            `Транзакция ${signature} завершилась ошибкой.`,
          );

          if (isSelling) {
            restorePosition.run(position.mint);

            const restored = getOpenPositionByMint.get(position.mint) as
              | Position
              | undefined;

            if (restored) {
              schedulePositionExit(restored, SELL_RETRY_INTERVAL_MS);
            }
          } else {
            resetBuy.run(position.mint);
          }

          continue;
        }

        // Транзакция confirmed. Для удаления позиции ждём finalized баланс.
        const balance = await getTokenBalance(
          new PublicKey(position.mint),
          FINALIZED,
        );

        if (isSelling) {
          if (balance.lte(SELL_DUST_AMOUNT)) {
            deleteSoldPosition.run(position.mint);
            clearExitTimer(position.mint);

            console.log(
              "✅ SELL подтверждён, позиция удалена:",
              position.mint,
              "Остаток:",
              balance.toString(),
            );
          } else {
            // Транзакция прошла, но токены ещё остались.
            // Не запускаем повтор автоматически, пока не проверим состояние.
            console.warn(
              "SELL confirmed, но токены остались. Позиция остаётся selling:",
              position.mint,
              "Остаток:",
              balance.toString(),
            );
          }

          continue;
        }

        if (balance.gt(new BN(0))) {
          updateRecoveredPosition.run(
            BUY_AMOUNT_SOL,
            balance.toString(),
            new Date().toISOString(),
            position.mint,
          );

          const recovered = getOpenPositionByMint.get(position.mint) as
            | Position
            | undefined;

          if (recovered) schedulePositionExit(recovered);

          console.log("✅ BUY восстановлен:", position.mint);
        } else {
          resetBuy.run(position.mint);

          console.warn(
            "BUY confirmed, но токены не обнаружены:",
            position.mint,
          );
        }
      } catch (error) {
        console.error(
          `Ошибка сверки ${position.mint}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  } finally {
    reconciling = false;
  }
}

// ======================================================
// START
// ======================================================

export async function startTrading(): Promise<void> {
  if (active) return;

  active = true;

  console.log("\n🚀 ТОРГОВЛЯ ЗАПУЩЕНА");
  console.log("Wallet:", wallet.publicKey.toBase58());
  console.log("BUY:", BUY_AMOUNT_SOL, "SOL");
  console.log("TIME EXIT:", HOLD_TIME_MS / 1000, "секунд");
  console.log("BUY slippage:", getSlippageFraction() * 100, "%");
  console.log("SELL slippage protection: отключена (100%)");
  console.log("SELL fallback: balance - 1 при Overflow 6024");
  console.log("Confirmation: confirmed -> finalized reconciliation");
  console.log("Max positions:", MAX_OPEN_POSITIONS);
  console.log("Мониторинг цены: отключён");
  console.log("Take Profit: отключён");
  console.log("Stop Loss: отключён");

  try {
    await reconcilePendingPositions();

    reconcileTimer = setInterval(() => {
      if (active) {
        void reconcilePendingPositions();
      }
    }, RECONCILE_INTERVAL_MS);

    scheduleAllOpenPositions();

    console.log(
      "✅ Локальные таймеры выхода активны.",
    );
  } catch (error) {
    active = false;

    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }

    console.error(
      "Ошибка запуска торговли:",
      error instanceof Error ? error.message : error,
    );

    throw error;
  }
}

// ======================================================
// PROCESS CANDIDATES
// ======================================================

export async function processTradeCandidates(): Promise<void> {
  if (!active || processingCandidates) {
    return;
  }

  processingCandidates = true;

  try {
    const count = countPositions.get() as {
      count: number;
    };

    let available = MAX_OPEN_POSITIONS - count.count;

    if (available <= 0) return;

    const candidates = getCandidates.all() as Candidate[];

    for (const candidate of candidates) {
      if (!active || available <= 0) {
        break;
      }

      const current = countPositions.get() as {
        count: number;
      };

      if (current.count >= MAX_OPEN_POSITIONS) {
        break;
      }

      await buyToken(candidate);

      const updated = countPositions.get() as {
        count: number;
      };

      available = MAX_OPEN_POSITIONS - updated.count;
    }
  } catch (error) {
    console.error(
      "Ошибка обработки кандидатов:",
      error instanceof Error ? error.message : error,
    );
  } finally {
    processingCandidates = false;
  }
}

// ======================================================
// STOP
// ======================================================

export function stopTrading(): void {
  active = false;

  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }

  for (const timer of exitTimers.values()) {
    clearTimeout(timer);
  }

  exitTimers.clear();

  console.log("🔴 Контроль времени удержания остановлен");
}
