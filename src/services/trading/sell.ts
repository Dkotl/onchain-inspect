
import {
    TOKEN_2022_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

import { PUMP_SDK } from "@pump-fun/pump-sdk";

import {
    ComputeBudgetProgram,
    PublicKey,
    TransactionMessage,
    VersionedTransaction,
} from "@solana/web3.js";

import BN from "bn.js";

import { connection, pumpSdk, wallet } from "./conections.js";

import {
    finishSell,
    resetSell,
} from "./db-query.js";

import { getSdkSlippage, getTokenBalance } from "./utils.js";

const CONFIRM_TIMEOUT_MS = 30_000;

export async function sellToken(mintString: string): Promise<void> {
    const mint = new PublicKey(mintString);

    let signature: string | null = null;

    try {
        const balance = await getTokenBalance(mint);

        if (balance.isZero()) {
            throw new Error("Баланс токена равен нулю");
        }

        const mintInfo = await connection.getAccountInfo(mint, "confirmed");

        if (!mintInfo) {
            throw new Error("Mint account не найден");
        }

        const tokenProgram = mintInfo.owner;

        if (
            !tokenProgram.equals(TOKEN_PROGRAM_ID) &&
            !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)
        ) {
            throw new Error("Неизвестная Token Program");
        }

        const [global, sellState] = await Promise.all([
            pumpSdk.fetchGlobal(),
            pumpSdk.fetchSellState(
                mint,
                wallet.publicKey,
                tokenProgram,
            ),
        ]);

        if (sellState.bondingCurve.complete) {
            throw new Error(
                "Bonding curve завершена. Токен мог мигрировать в PumpSwap.",
            );
        }

        const instructions = await PUMP_SDK.sellV2Instructions({
            global,
            bondingCurveAccountInfo: sellState.bondingCurveAccountInfo,
            bondingCurve: sellState.bondingCurve,
            mint,
            user: wallet.publicKey,
            amount: balance,
            quoteAmount: new BN(0),
            slippage: getSdkSlippage(),
            tokenProgram,
            quoteTokenProgram: sellState.quoteTokenProgram,
        });

        if (!Array.isArray(instructions) || instructions.length === 0) {
            throw new Error("Pump SDK не вернул инструкции продажи");
        }

        const latest = await connection.getLatestBlockhash("confirmed");

        const message = new TransactionMessage({
            payerKey: wallet.publicKey,
            recentBlockhash: latest.blockhash,
            instructions: [
                ComputeBudgetProgram.setComputeUnitLimit({
                    units: 200_000,
                }),
                ...instructions,
            ],
        }).compileToV0Message();

        const transaction = new VersionedTransaction(message);

        transaction.sign([wallet]);

        signature = await connection.sendTransaction(transaction, {
            skipPreflight: false,
            maxRetries: 3,
        });

        console.log(`📤 SELL отправлен ${mintString}: ${signature}`);

        const confirmation = await Promise.race([
            connection.confirmTransaction(
                {
                    signature,
                    blockhash: latest.blockhash,
                    lastValidBlockHeight: latest.lastValidBlockHeight,
                },
                "confirmed",
            ),
            new Promise<never>((_, reject) =>
                setTimeout(
                    () => reject(new Error("Таймаут подтверждения SELL")),
                    CONFIRM_TIMEOUT_MS,
                ),
            ),
        ]);

        if (confirmation.value.err) {
            throw new Error(
                `SELL transaction failed: ${JSON.stringify(
                    confirmation.value.err,
                )}`,
            );
        }

        const remaining = await getTokenBalance(mint);

        if (!remaining.isZero()) {
            throw new Error(
                `После SELL остался баланс: ${remaining.toString()}`,
            );
        }

        finishSell.run(signature, mintString);

        console.log(`✅ Позиция закрыта ${mintString}: ${signature}`);
    } catch (error) {
        console.error(
            `❌ Ошибка продажи ${mintString}:`,
            error instanceof Error ? error.message : error,
        );

        // Если транзакция уже отправлена, не возвращаем позицию
        // в open автоматически: её результат может быть неизвестен.
        if (!signature) {
            resetSell.run(mintString);
        } else {
            console.error(
                `⚠️ SELL отправлен (${signature}), но результат не подтверждён. ` +
                "Позиция оставлена в статусе selling для проверки.",
            );
        }
    }
}
