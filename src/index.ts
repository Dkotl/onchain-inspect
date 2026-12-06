import "dotenv/config";

import { Connection } from "@solana/web3.js";
import { startPumpFunScanner } from "./pumpfun-scanner.js";

async function main() {
  const rpcUrl = process.env.SOLANA_RPC_URL;
  const wsUrl = process.env.SOLANA_WSS_URL;

  if (!rpcUrl || !wsUrl) {
    throw new Error(
      "Укажи SOLANA_RPC_URL и SOLANA_WSS_URL в .env"
    );
  }

  const connection = new Connection(rpcUrl, {
    commitment: "confirmed",
    wsEndpoint: wsUrl,
  });

  console.log("Подключаемся к Solana...");

  const version = await connection.getVersion();

  console.log("Подключение успешно!");
  console.log("Solana version:", version["solana-core"]);

  startPumpFunScanner(connection);
}

main().catch((error) => {
  console.error("Ошибка приложения:", error);
  process.exit(1);
});
