import {
  connectPumpPortal,
  disconnectPumpPortal,
} from "./services/pumpportal.js";

import {
  startTokenMonitor,
  stopTokenMonitor,
} from "./services/token-monitor.js";

import { db } from "./database/db.js";

console.log("🚀 Бот запущен");

connectPumpPortal();

startTokenMonitor({
  filter: true,
  trade: true,
});

process.on("SIGINT", () => {
  console.log("\nОстанавливаем бота...");

  stopTokenMonitor();
  disconnectPumpPortal();

  db.close();

  process.exit(0);
});
