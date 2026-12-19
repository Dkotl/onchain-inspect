import { sellAllTokens } from "./actions/sell_all_wallet_tokens.js";
import { CONFIG } from "./config/config.js";
import {
  connectPumpPortal,
  disconnectPumpPortal,
} from "./connections/connect_pumpportal.js";
import { inspectNewToken } from "./services/inspect_new_token.js";

async function main() {
  try {
    await sellAllTokens();

    connectPumpPortal((token) => {
      console.log(`\n🔔 Новый токен: ${token.symbol} (${token.mint})`);
      void inspectNewToken(token, CONFIG);
    });

    console.log("🟢 Бот запущен. Ожидаем новые токены...");

    process.on("SIGINT", () => {
      console.log("\nОстанавливаем бота...");

      disconnectPumpPortal();

      process.exit(0);
    });
  } catch (e) {
    console.error("❌ Ошибка main:", e instanceof Error ? e.message : e);
  }
}

main();
