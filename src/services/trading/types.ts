export interface Candidate {
  mint: string;
  name: string | null;
  symbol: string | null;
}
export interface WalletToken {
  mint: string;
  amountRaw: string;
  uiAmount: number;
  decimals: number;
}
