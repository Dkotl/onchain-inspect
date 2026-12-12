import { connectPumpPortal, disconnectPumpPortal } from "./services/pumpportal.js";
import { db } from "./database/db.js";

console.log("🚀 Бот запущен");

connectPumpPortal();

process.on("SIGINT", () => {
  console.log("\nОстанавливаем бота...");

  disconnectPumpPortal();

  db.close();

  process.exit(0);
});
