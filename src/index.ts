import { CONFIG } from "./config.js";
import { connectPumpPortal, disconnectPumpPortal } from "./services/connections/connect_pumpportal.js";
import { inspectNewToken } from "./services/inspect_new_token.js";
import { sellAllTokens } from "./services/trading/sell_all_wallet_tokens.js";

async function main() {
  try {
    await sellAllTokens();

    connectPumpPortal((token) => {
      void inspectNewToken(token , CONFIG);
    });

    console.log("🟢 Бот запущен. Ожидаем новые токены...");

    process.on("SIGINT", () => {
      console.log("\nОстанавливаем бота...");

      disconnectPumpPortal();

      process.exit(0);
    });

  } catch (e) {
    console.error(
      "❌ Ошибка main:",
      e instanceof Error ? e.message : e,
    );
  }
}

main();

