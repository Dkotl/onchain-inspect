import "dotenv/config";
export const WS_PUMP_PORTAL_URL = "wss://pumpportal.fun/api/data";


export const HELIUS_API_KEY = process.env.HELIUS_API_KEY || "";
export const HELIUS_RPC_URL = HELIUS_API_KEY
  ? `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";

export const HELIUS_WS_URL = HELIUS_API_KEY
  ? `wss://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";

export const BUY_AMOUNT_SOL = 0.01;
export const MAX_OPEN_POSITIONS = 5;

export const SLIPPAGE = 0.05;

export const WALLET_PRIVATE_KEY = process.env.WALLET_PRIVATE_KEY || "";

export const TOKEN_CHECK_DELAY_MS = 5_000;
export const TOKEN_CHECK_INTERVAL_MS = 1_000;

export const STRATEGY_WINDOW_SECONDS = 5;
export const STRATEGY_BUYER_SHARE_MAX = 30;
export const STRATEGY_BUYS_2_TO_5_MAX = 5;

export const POSITION_HOLD_MS = 60_000;

export const WS_CHECK_INTERVAL_MS = 3_000;
export const CONFIG = {
  heliusApiKey: HELIUS_API_KEY,
  heliusRpcUrl: HELIUS_RPC_URL,

  windowSeconds: 5,
  scanLimit: 100,
  timeoutMs: 20_000,

  buyDelayMs: 5_000,
  sellDelayMs: 60_000,
};
