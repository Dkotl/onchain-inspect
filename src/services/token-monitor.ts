import { db } from "../database/db.js";

import {
  TOKEN_CHECK_DELAY_MS,
  TOKEN_CHECK_INTERVAL_MS,
} from "../config.js";

// Получаем токены, которые ожидают проверки
const getPendingTokens = db.prepare(`
  SELECT mint, name, symbol, received_at
  FROM tokens
  WHERE received_at <= ?
  ORDER BY received_at ASC
`);

let timer: NodeJS.Timeout | undefined;

function checkTokens() {
  const checkTime = Date.now() - TOKEN_CHECK_DELAY_MS;

  const tokens = getPendingTokens.all(
    new Date(checkTime).toISOString(),
  ) as {
    mint: string;
    name: string | null;
    symbol: string | null;
    received_at: string;
  }[];

  if (tokens.length === 0) {
    console.log("⏳ Пока нет токенов для проверки");
    return;
  }

  console.log(`\n🔎 Найдено токенов для проверки: ${tokens.length}`);

  for (const token of tokens) {
    console.log("--------------------------------");
    console.log("Mint:", token.mint);
    console.log("Name:", token.name);
    console.log("Symbol:", token.symbol);
    console.log("Получен:", token.received_at);

    console.log("✅ Время ожидания 2 минуты прошло");
  }
}

export function startTokenMonitor() {
  console.log("🟢 Мониторинг времени запущен");

  checkTokens();

  timer = setInterval(
    checkTokens,
    TOKEN_CHECK_INTERVAL_MS,
  );
}

export function stopTokenMonitor() {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
