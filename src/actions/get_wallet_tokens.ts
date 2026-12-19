import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { connection } from "../connections/connect_rpc.js";
import { wallet } from "../connections/connect_wallet.js";
import { WalletToken } from "../lib/types.js";

export async function getWalletTokens(): Promise<WalletToken[]> {
  const [splAccounts, token2022Accounts] = await Promise.all([
    connection.getParsedTokenAccountsByOwner(wallet.publicKey, {
      programId: TOKEN_PROGRAM_ID,
    }),
    connection.getParsedTokenAccountsByOwner(wallet.publicKey, {
      programId: TOKEN_2022_PROGRAM_ID,
    }),
  ]);

  const allAccounts = [...splAccounts.value, ...token2022Accounts.value];
  const tokens: WalletToken[] = [];

  for (const { account } of allAccounts) {
    const info = account.data.parsed.info;
    const amountRaw: string = info.tokenAmount.amount;

    // Пропускаем пустые аккаунты (где баланс 0)
    if (amountRaw === "0") continue;

    tokens.push({
      mint: info.mint,
      amountRaw,
      uiAmount: info.tokenAmount.uiAmount ?? 0,
      decimals: info.tokenAmount.decimals,
    });
  }

  return tokens;
}
