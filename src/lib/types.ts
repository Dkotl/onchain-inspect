export interface NewTokenEvent {
  mint: string;
  name: string;
  symbol: string;
  traderPublicKey: string;
  initialBuy: number;
  solAmount: number;
  bondingCurveKey: string;
  vTokensInBondingCurve: number;
  vSolInBondingCurve: number;
  marketCapSol: number;
  signature: string;
  txType: "create";
}
export interface WalletToken {
  mint: string;
  amountRaw: string;
  uiAmount: number;
  decimals: number;
}

export interface NormalizedTrade {
  type: "buy" | "sell";
  signature: string;
  wallet: string;
  timestamp: number;
  solAmount: number;
  quoteAmount: number;
  quoteCurrency: "SOL" | "USDC" | "UNKNOWN";
  tokenAmount: number;
}
