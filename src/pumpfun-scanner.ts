
import {
  Connection,
  PublicKey,
  Logs,
} from "@solana/web3.js";

const PUMPFUN_PROGRAM_ID = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
);

const processed = new Set<string>();

function isCreation(logs: string[]): boolean {
  return logs.some((log) =>
    /Instruction:\s*Create(?:V\d+)?(?:\s|$)/i.test(log)
  );
}

async function processCreation(
  connection: Connection,
  signature: string,
  slot: number
) {
  try {
    const tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });

    if (!tx || !tx.meta || tx.meta.err) {
      return;
    }

    console.log("\n================================");
    console.log("ВОЗМОЖНОЕ СОЗДАНИЕ ТОКЕНА PUMPFUN");
    console.log("================================");

    console.log("Signature:", signature);
    console.log("Slot:", String(slot));
    console.log(
      "Time:",
      tx.blockTime
        ? new Date(Number(tx.blockTime) * 1000).toLocaleString()
        : "Unknown"
    );

    console.log("Transaction loaded successfully");

    // Следующий этап:
    // извлечение mint, creator, name, symbol
  } catch (error) {
    console.error(
      "Ошибка загрузки создания:",
      signature,
      error
    );
  }
}

export function startPumpFunScanner(
  connection: Connection
) {
  console.log("Pump.fun WebSocket scanner запущен");
  console.log("Ожидаем создания токенов...");

  const subscriptionId = connection.onLogs(
    PUMPFUN_PROGRAM_ID,
    (event: Logs, context) => {
      if (event.err) return;

      const signature = event.signature;

      if (processed.has(signature)) return;

      if (!isCreation(event.logs)) return;

      processed.add(signature);

      if (processed.size > 20_000) {
        const oldest = processed.values().next().value;
        if (oldest) processed.delete(oldest);
      }

      console.log("\nОбнаружена инструкция создания!");
      console.log("Signature:", signature);
      console.log("Slot:", context.slot);

      void processCreation(
        connection,
        signature,
        Number(context.slot)
      );
    },
    "confirmed"
  );

  console.log("Подписка активна. ID:", subscriptionId);

  return subscriptionId;
}
