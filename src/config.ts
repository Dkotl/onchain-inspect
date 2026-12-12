import "dotenv/config";
export const WS_URL = "wss://pumpportal.fun/api/data";

export const DB_DIR = "data";
export const DB_FILE = "tokens.db";
// Через сколько времени проверять токен
export const TOKEN_CHECK_DELAY_MS = 2 * 60 * 1000;

// Как часто проверять очередь
export const TOKEN_CHECK_INTERVAL_MS = 15 * 1000;

export const HELIUS_API_KEY = process.env.HELIUS_API_KEY;

export const HELIUS_RPC_URL = HELIUS_API_KEY
  ? `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";
