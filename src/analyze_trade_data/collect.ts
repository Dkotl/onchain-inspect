import {
  closeDb,
  getAllTokens,
  saveToken,
  updateTokenTransactions,
} from "./database/db.js";
import { CONFIG } from "../config/config.js";
import {
  connectPumpPortal,
  disconnectPumpPortal,
} from "../connections/connect_pumpportal.js";
import { delay } from "../lib/utils.js";
import { collectTokenTransactions } from "../services/get_token_transactions.js";

const seenMints = new Set<string>();

async function main() {
  try {
    // const tokens = getAllTokens();
    // console.log(tokens)
    connectPumpPortal(async (token) => {
      if (seenMints.has(token.mint)) return;
      seenMints.add(token.mint);

      console.log(`\n🔔 Новый токен: ${token.symbol} (${token.mint})`);
      const tokenCreationTime = Math.floor(Date.now() / 1000);

      try {
        saveToken(token.mint, tokenCreationTime, token);
        await delay(3 * 60 * 1000);

        const { trades } = await collectTokenTransactions({
          mint: token.mint,
          creationTime: tokenCreationTime,
          heliusApiKey: CONFIG.heliusApiKey,
          windowSeconds: 3 * 60,
          allPages: true,
        });

        updateTokenTransactions(token.mint, trades);
        console.log(`✅ Сохранено ${trades.length} сделок для ${token.symbol} (${token.mint})`);
      } catch (err) {
        console.error(
          `❌ Ошибка обработки токена ${token.mint}:`,
          err instanceof Error ? err.message : err,
        );
      } finally {
        seenMints.delete(token.mint);
      }
    });

    console.log("🟢 Бот запущен. Ожидаем новые токены...");

    process.on("SIGINT", () => {
      console.log("\nОстанавливаем бота...");
      disconnectPumpPortal();
      closeDb();
      process.exit(0);
    });
  } catch (e) {
    console.error("❌ Ошибка main:", e instanceof Error ? e.message : e);
    closeDb();
  }
}

main();
