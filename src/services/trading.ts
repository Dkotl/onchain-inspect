
import "dotenv/config";

import BN from "bn.js";
import bs58 from "bs58";

import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import {
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
  PUMP_SDK,
  OnlinePumpSdk,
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
  STOP_LOSS_PERCENT,
  TAKE_PROFIT_PERCENT,
  WALLET_PRIVATE_KEY,
} from "../config.js";

const LAMPORTS_PER_SOL = 1_000_000_000;
const COMMITMENT = "confirmed";
const CHECK_INTERVAL_MS = 5_000;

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
  SELECT mint, name, symbol, entry_sol, token_amount_raw,
         position_status, buy_signature, sell_signature
  FROM tokens
  WHERE position_status IN ('open', 'buying', 'selling')
`);

const reserveBuy = db.prepare(`
  UPDATE tokens
  SET position_status = 'buying',
      entry_sol = ?,
      buy_signature = NULL,
      sell_signature = NULL
  WHERE mint = ? AND position_status IS NULL
`);

const saveBuySignature = db.prepare(`
  UPDATE tokens
  SET buy_signature = ?
  WHERE mint = ? AND position_status = 'buying'
`);

const finishBuy = db.prepare(`
  UPDATE tokens
  SET position_status = 'open',
      entry_sol = ?,
      token_amount_raw = ?,
      opened_at = ?
  WHERE mint = ? AND position_status = 'buying'
`);

const resetBuy = db.prepare(`
  UPDATE tokens
  SET position_status = NULL,
      entry_sol = NULL,
      token_amount_raw = NULL,
      buy_signature = NULL
  WHERE mint = ? AND position_status = 'buying'
`);

const reserveSell = db.prepare(`
  UPDATE tokens
  SET position_status = 'selling'
  WHERE mint = ? AND position_status = 'open'
`);

const saveSellSignature = db.prepare(`
  UPDATE tokens
  SET sell_signature = ?
  WHERE mint = ? AND position_status = 'selling'
`);

const restorePosition = db.prepare(`
  UPDATE tokens
  SET position_status = 'open'
  WHERE mint = ? AND position_status = 'selling'
`);

const deleteSoldPosition = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ? AND position_status = 'selling'
`);

const updateRecoveredPosition = db.prepare(`
  UPDATE tokens
  SET position_status = 'open',
      entry_sol = ?,
      token_amount_raw = ?,
      opened_at = COALESCE(opened_at, ?)
  WHERE mint = ? AND position_status = 'buying'
`);

let active = false;
let processingCandidates = false;
let checkTimer: ReturnType<typeof setInterval> | null = null;

const checkingPositions = new Set<string>();

function toSol(value: BN): number {
  return value.toNumber() / LAMPORTS_PER_SOL;
}

function toBN(value: bigint | string): BN {
  return new BN(value.toString());
}

async function getTokenBalance(mint: PublicKey): Promise<BN> {
  const mintInfo = await connection.getAccountInfo(mint, COMMITMENT);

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

  const accountInfo = await connection.getAccountInfo(ata, COMMITMENT);

  if (!accountInfo) {
    return new BN(0);
  }

  const account = await getAccount(
    connection,
    ata,
    COMMITMENT,
    tokenProgram,
  );

  return toBN(account.amount);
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

  onSubmitted(signature);

  const confirmation = await connection.confirmTransaction(
    {
      signature,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    },
    COMMITMENT,
  );

  if (confirmation.value.err) {
    throw new Error(
      `Транзакция завершилась ошибкой: ${JSON.stringify(
        confirmation.value.err,
      )}`,
    );
  }

  return signature;
}

async function buyToken(token: Candidate): Promise<void> {
  const reservation = reserveBuy.run(BUY_AMOUNT_SOL, token.mint);

  if (!reservation.changes) return;

  console.log(`\n🟢 BUY ${token.symbol ?? token.mint}`);

  try {
    const mint = new PublicKey(token.mint);
    const tokenProgram = await getTokenProgram(mint);

    const before = await getTokenBalance(mint);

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
      slippage: SLIPPAGE * 100,
      tokenProgram,
    });

    const signature = await sendInstructions(
      instructions,
      (sig) => {
        saveBuySignature.run(sig, token.mint);
      },
    );

    const after = await getTokenBalance(mint);
    const received = after.sub(before);

    if (received.lte(new BN(0))) {
      throw new Error(
        "BUY подтверждён, но баланс токена не увеличился. Требуется сверка.",
      );
    }

    finishBuy.run(
      BUY_AMOUNT_SOL,
      received.toString(),
      new Date().toISOString(),
      token.mint,
    );

    console.log("✅ BUY подтверждён:", signature);
    console.log("Получено токенов:", received.toString());
  } catch (error) {
    console.error(
      `❌ BUY ${token.mint}:`,
      error instanceof Error ? error.message : error,
    );

    const row = db
      .prepare(`SELECT buy_signature FROM tokens WHERE mint = ?`)
      .get(token.mint) as
      | { buy_signature: string | null }
      | undefined;

    if (!row?.buy_signature) {
      resetBuy.run(token.mint);
    } else {
      console.warn(
        "Подпись BUY сохранена. Оставляем buying для сверки.",
      );
    }
  }
}

async function getSellQuote(
  mint: PublicKey,
  amount: BN,
): Promise<BN> {
  const tokenProgram = await getTokenProgram(mint);

  const [global, feeConfig, state] = await Promise.all([
    pumpSdk.fetchGlobal(),
    pumpSdk.fetchFeeConfig(),
    pumpSdk.fetchSellState(mint, wallet.publicKey, tokenProgram),
  ]);

  if (state.bondingCurve.complete) {
    throw new Error(
      "Токен мигрировал в PumpSwap. Bonding curve больше не подходит для продажи.",
    );
  }

  return getSellSolAmountFromTokenAmount({
    global,
    feeConfig,
    mintSupply: state.bondingCurve.tokenTotalSupply,
    bondingCurve: state.bondingCurve,
    amount,
  });
}

async function sellPosition(position: Position): Promise<void> {
  if (!reserveSell.run(position.mint).changes) return;

  console.log(`\n🔴 SELL ${position.symbol ?? position.mint}`);

  try {
    const mint = new PublicKey(position.mint);
    const tokenProgram = await getTokenProgram(mint);
    const balance = await getTokenBalance(mint);

    if (balance.lte(new BN(0))) {
      throw new Error(
        "Баланс токена равен нулю. Позиция сохранена для сверки.",
      );
    }

    const [global, feeConfig, state] = await Promise.all([
      pumpSdk.fetchGlobal(),
      pumpSdk.fetchFeeConfig(),
      pumpSdk.fetchSellState(mint, wallet.publicKey, tokenProgram),
    ]);

    if (state.bondingCurve.complete) {
      throw new Error(
        "Токен мигрировал в PumpSwap. Продажа через bonding curve запрещена.",
      );
    }

    const solAmount = getSellSolAmountFromTokenAmount({
      global,
      feeConfig,
      mintSupply: state.bondingCurve.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: balance,
    });

    const instructions = await PUMP_SDK.sellV2Instructions({
      global,
      bondingCurveAccountInfo: state.bondingCurveAccountInfo,
      bondingCurve: state.bondingCurve,
      mint,
      user: wallet.publicKey,
      amount: balance,
      quoteAmount: solAmount,
      slippage: SLIPPAGE * 100,
      tokenProgram,
    });

    const signature = await sendInstructions(
      instructions,
      (sig) => {
        saveSellSignature.run(sig, position.mint);
      },
    );

    const balanceAfter = await getTokenBalance(mint);

    if (balanceAfter.gt(new BN(0))) {
      throw new Error(
        `После SELL остался баланс ${balanceAfter.toString()}. Строка сохранена.`,
      );
    }

    deleteSoldPosition.run(position.mint);

    console.log("✅ SELL подтверждён:", signature);
    console.log("Позиция удалена из БД");
  } catch (error) {
    console.error(
      `❌ SELL ${position.mint}:`,
      error instanceof Error ? error.message : error,
    );

    const row = db
      .prepare(`SELECT sell_signature FROM tokens WHERE mint = ?`)
      .get(position.mint) as
      | { sell_signature: string | null }
      | undefined;

    if (!row?.sell_signature) {
      restorePosition.run(position.mint);
      console.warn(
        "SELL не был отправлен. Позиция возвращена в open.",
      );
    } else {
      console.warn(
        "Подпись SELL сохранена. Оставляем selling для последующей сверки.",
      );
    }
  }
}

async function checkPosition(mintString: string): Promise<void> {
  if (!active || checkingPositions.has(mintString)) return;

  checkingPositions.add(mintString);

  try {
    const position = db
      .prepare(
        `
        SELECT mint, name, symbol, entry_sol, token_amount_raw,
               position_status, buy_signature, sell_signature
        FROM tokens
        WHERE mint = ? AND position_status = 'open'
        `,
      )
      .get(mintString) as Position | undefined;

    if (!position || !position.entry_sol) return;

    const mint = new PublicKey(mintString);
    const balance = await getTokenBalance(mint);

    if (balance.lte(new BN(0))) {
      console.error(
        "⚠️ Нулевой баланс открытой позиции:",
        mintString,
      );
      return;
    }

    const solOut = await getSellQuote(mint, balance);
    const currentValue = toSol(solOut);

    const pnl =
      (currentValue / position.entry_sol - 1) * 100;

    console.log(
      `📊 ${position.symbol ?? mintString}: ${pnl.toFixed(2)}%`,
    );

    if (pnl >= TAKE_PROFIT_PERCENT) {
      console.log("🎯 TAKE PROFIT");
      await sellPosition(position);
    } else if (pnl <= -STOP_LOSS_PERCENT) {
      console.log("🛑 STOP LOSS");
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

async function reconcilePendingPositions(): Promise<void> {
  const positions = getPositions.all() as Position[];

  for (const position of positions) {
    if (position.position_status === "open") continue;

    try {
      const signature =
        position.position_status === "selling"
          ? position.sell_signature
          : position.buy_signature;

      if (!signature) {
        if (position.position_status === "buying") {
          const balance = await getTokenBalance(
            new PublicKey(position.mint),
          );

          if (balance.gt(new BN(0))) {
            updateRecoveredPosition.run(
              BUY_AMOUNT_SOL,
              balance.toString(),
              new Date().toISOString(),
              position.mint,
            );
          } else {
            resetBuy.run(position.mint);
          }
        } else if (position.position_status === "selling") {
          restorePosition.run(position.mint);
        }

        continue;
      }

      const result = await connection.getSignatureStatuses(
        [signature],
        { searchTransactionHistory: true },
      );

      const status = result.value[0];

      if (!status) continue;

      if (status.err) {
        if (position.position_status === "selling") {
          restorePosition.run(position.mint);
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

      const balance = await getTokenBalance(
        new PublicKey(position.mint),
      );

      if (position.position_status === "selling") {
        if (balance.isZero()) {
          deleteSoldPosition.run(position.mint);
          console.log(
            "✅ Восстановлена продажа:",
            position.mint,
          );
        } else {
          restorePosition.run(position.mint);
          console.warn(
            "SELL подтверждён, остаток токенов есть:",
            position.mint,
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

        console.log(
          "✅ Восстановлена покупка:",
          position.mint,
        );
      } else {
        resetBuy.run(position.mint);
      }
    } catch (error) {
      console.error(
        `Ошибка сверки ${position.mint}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

export async function startTrading(): Promise<void> {
  if (active) return;

  active = true;

  console.log("\n🚀 ТОРГОВЛЯ ЗАПУЩЕНА");
  console.log("Wallet:", wallet.publicKey.toBase58());
  console.log("BUY:", BUY_AMOUNT_SOL, "SOL");
  console.log("TP:", TAKE_PROFIT_PERCENT, "%");
  console.log("SL:", STOP_LOSS_PERCENT, "%");
  console.log("Slippage:", SLIPPAGE * 100, "%");
  console.log("Max positions:", MAX_OPEN_POSITIONS);

  await reconcilePendingPositions();

  checkTimer = setInterval(() => {
    if (!active) return;

    void (async () => {
      const positions = getPositions.all() as Position[];

      for (const position of positions) {
        if (!active) break;

        if (position.position_status === "open") {
          await checkPosition(position.mint);
        }
      }
    })();
  }, CHECK_INTERVAL_MS);
}

export async function processTradeCandidates(): Promise<void> {
  if (!active || processingCandidates) return;

  processingCandidates = true;

  try {
    const count = countPositions.get() as { count: number };
    let available = MAX_OPEN_POSITIONS - count.count;

    if (available <= 0) return;

    const candidates = getCandidates.all() as Candidate[];

    for (const candidate of candidates) {
      if (!active || available <= 0) break;

      const current = countPositions.get() as { count: number };

      if (current.count >= MAX_OPEN_POSITIONS) break;

      await buyToken(candidate);

      const updated = countPositions.get() as { count: number };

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

export function stopTrading(): void {
  active = false;

  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }

  console.log(
    "🔴 Мониторинг торговых позиций остановлен",
  );
}
