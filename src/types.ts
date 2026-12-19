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

