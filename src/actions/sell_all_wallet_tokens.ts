import { connection } from "../connections/connect_rpc.js";
import { wallet } from "../connections/connect_wallet.js";
import { delay } from "../lib/utils.js";
import { getWalletTokens } from "./get_wallet_tokens.js";
import { sellToken } from "./sell_token.js";

export async function sellAllTokens(): Promise<void> {
  console.log(`👛 Кошелек: ${wallet.publicKey.toBase58()}`);

  const solBalance = await connection.getBalance(wallet.publicKey);
  console.log(`💰 Баланс SOL: ${(solBalance / 1e9).toFixed(4)} SOL`);

  const tokens = await getWalletTokens();

  if (tokens.length === 0) {
    console.log("✨ На кошельке нет других токенов.");
    return;
  }

  console.log(`\n📋 Найдено токенов (${tokens.length}):`);
  for (const t of tokens) {
    console.log(` - ${t.mint} | Баланс: ${t.uiAmount}`);
  }

  console.log("\n🔥 Начинаем распродажу...");
  for (const t of tokens) {
    if (t.mint === "A3ay9TSfWZmgnfyrVvRV2y1Q7YWDGiueCb3NqPomJ6ub") {
      console.log();
      continue;
    }
    try {
      console.log(`Продаем ${t.mint}...`);
      await sellToken(t.mint);
      await delay(1000); // Небольшая задержка между продажами
    } catch (e) {
      console.error(`❌ Не удалось продать ${t.mint}:`, e);
    }
  }
}
