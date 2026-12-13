import "dotenv/config";

export const WS_URL = "wss://pumpportal.fun/api/data";

export const DB_DIR = "data";
export const DB_FILE = "tokens.db";

export const TOKEN_CHECK_DELAY_MS = 2 * 60 * 1000;
export const TOKEN_CHECK_INTERVAL_MS = 15 * 1000;

export const HELIUS_API_KEY = process.env.HELIUS_API_KEY;

export const HELIUS_RPC_URL = HELIUS_API_KEY
  ? `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";

export const HELIUS_WS_URL = HELIUS_API_KEY
  ? `wss://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";

// Торговые настройки
export const BUY_AMOUNT_SOL = 0.01;
export const TAKE_PROFIT_PERCENT = 35;
export const STOP_LOSS_PERCENT = 15;
export const MAX_OPEN_POSITIONS = 40;
export const SLIPPAGE = 0.05;

// Секретный ключ хранится только локально в .env
export const WALLET_PRIVATE_KEY = process.env.WALLET_PRIVATE_KEY;
export const WS_CHECK_INTERVAL_MS = 3_000;
