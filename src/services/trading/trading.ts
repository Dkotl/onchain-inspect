import "dotenv/config";

import { BUY_AMOUNT_SOL, MAX_OPEN_POSITIONS } from "../../config.js";
import { buyToken } from "./bye.js";
import { wallet } from "./conections.js";
import { countPositions, getCandidates } from "./db-query.js";
import { Candidate } from "./types.js";
import { getSdkSlippage } from "./utils.js";

// ======================================================
// STATE
// ======================================================

let active = false;
let processing = false;

// ======================================================
// PROCESS CANDIDATES
// ======================================================

export async function processTradeCandidates(): Promise<void> {
  if (!active || processing) return;

  processing = true;

  try {
    const positions = countPositions.get() as {
      count: number;
    };

    let available = MAX_OPEN_POSITIONS - positions.count;

    if (available <= 0) return;

    const candidates = getCandidates.all() as Candidate[];

    for (const candidate of candidates) {
      if (!active || available <= 0) break;

      const current = countPositions.get() as {
        count: number;
      };

      if (current.count >= MAX_OPEN_POSITIONS) break;

      await buyToken(candidate);

      const updated = countPositions.get() as {
        count: number;
      };

      available = MAX_OPEN_POSITIONS - updated.count;
    }
  } catch (error) {
    console.error(
      "Ошибка обработки кандидатов:",
      error instanceof Error ? error.message : error,
    );
  } finally {
    processing = false;
  }
}

// ======================================================
// START / STOP
// ======================================================

export function startTrading(): void {
  if (active) return;

  active = true;

  console.log("\n🚀 BUY MODULE STARTED");
  console.log("Wallet:", wallet.publicKey.toBase58());
  console.log("BUY:", BUY_AMOUNT_SOL, "SOL");
  console.log("Max positions:", MAX_OPEN_POSITIONS);
  console.log("Slippage:", getSdkSlippage(), "%");
}

export function stopTrading(): void {
  active = false;

  console.log("🔴 BUY MODULE STOPPED");
}
