import {
  BUY_AMOUNT_SOL,
  MAX_OPEN_POSITIONS,
  POSITION_HOLD_MS,
} from "../../config.js";

import {
  countPositions,
  getCandidates,
  getOpenPositions,
  reserveSell,
} from "./db-query.js";

import { buyToken } from "./bye.js";
import { sellToken } from "./sell.js";

let isActive = false;
let isProcessing = false;

export async function startTrading(): Promise<void> {
  isActive = true;
}

export function stopTrading(): void {
  isActive = false;
}

async function processDueSales(): Promise<void> {
  const positions = getOpenPositions.all();

  for (const position of positions) {
    const openedAt = new Date(position.opened_at).getTime();

    if (!Number.isFinite(openedAt)) {
      console.error(`Некорректный opened_at для ${position.mint}`);
      continue;
    }

    if (Date.now() < openedAt + POSITION_HOLD_MS) {
      continue;
    }

    const reserved = reserveSell.run(position.mint);

    if (reserved.changes === 0) continue;

    await sellToken(position.mint);
  }
}

export async function processTradeCandidates(): Promise<void> {
  if (!isActive || isProcessing) return;

  isProcessing = true;

  try {
    await processDueSales();

    const positions = countPositions.get() as { count: number };

    let available = MAX_OPEN_POSITIONS - positions.count;

    if (available <= 0) return;

    const candidates = getCandidates.all();

    for (const candidate of candidates) {
      if (!isActive || available <= 0) break;

      const current = countPositions.get() as { count: number };

      if (current.count >= MAX_OPEN_POSITIONS) break;

      try {
        await buyToken(candidate);

        const afterBuy = countPositions.get() as { count: number };
        available = MAX_OPEN_POSITIONS - afterBuy.count;
      } catch (error) {
        console.error(
          `Ошибка покупки ${candidate.mint}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  } finally {
    isProcessing = false;
  }
}
