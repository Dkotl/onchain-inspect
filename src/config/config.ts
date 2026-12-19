import "dotenv/config";

export const WS_PUMP_PORTAL_URL = "wss://pumpportal.fun/api/data";
export const HELIUS_API_KEY = process.env.HELIUS_API_KEY || "";
export const HELIUS_RPC_URL = HELIUS_API_KEY
  ? `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";
export const HELIUS_WS_URL = HELIUS_API_KEY
  ? `wss://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : "";
export const WALLET_PRIVATE_KEY = process.env.WALLET_PRIVATE_KEY || "";

export const SLIPPAGE = 0.05;

export const STRATEGY_BUYER_SHARE_MAX = 30;
export const STRATEGY_BUYS_2_TO_5_MAX = 5;

export const CONFIG = {
  buyAmountSol: 0.005,
  heliusApiKey: HELIUS_API_KEY,
  heliusRpcUrl: HELIUS_RPC_URL,

  buyDelayMs: 5_000,
  sellDelayMs: 60_000,
};
