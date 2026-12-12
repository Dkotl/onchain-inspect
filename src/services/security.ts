import "dotenv/config";

import { db } from "../database/db.js";
import { HELIUS_RPC_URL } from "../config.js";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

interface SecurityResult {
  mintAuthority: boolean;
  freezeAuthority: boolean;
}

function hasAuthority(data: Buffer, offset: number): boolean {
  const option = data.readUInt32LE(offset);

  return option !== 0;
}

async function getMintAuthorities(
  mint: string,
): Promise<SecurityResult> {
  if (!HELIUS_RPC_URL) {
    throw new Error("Не указан HELIUS_API_KEY в .env");
  }

  const response = await fetch(HELIUS_RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [
        mint,
        {
          encoding: "base64",
        },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`Helius HTTP ${response.status}`);
  }

  const json = await response.json() as any;

  if (json.error) {
    throw new Error(json.error.message ?? "Ошибка Helius RPC");
  }

  const account = json.result?.value;

  if (!account) {
    throw new Error("Mint account не найден");
  }

  if (
    account.owner !== TOKEN_PROGRAM &&
    account.owner !== TOKEN_2022_PROGRAM
  ) {
    throw new Error(`Неизвестная Token Program: ${account.owner}`);
  }

  const data = Buffer.from(account.data[0], "base64");

  if (data.length < 82) {
    throw new Error("Некорректный размер Mint account");
  }

  return {
    mintAuthority: hasAuthority(data, 0),
    freezeAuthority: hasAuthority(data, 46),
  };
}

const markPassed = db.prepare(`
  UPDATE tokens
  SET
    security_status = 'passed',
    security_checked_at = ?
  WHERE mint = ?
`);

const deleteToken = db.prepare(`
  DELETE FROM tokens
  WHERE mint = ?
`);

export async function checkTokenSecurity(mint: string): Promise<void> {
  console.log(`\n🛡 Проверяем безопасность: ${mint}`);

  try {
    const result = await getMintAuthorities(mint);

    console.log("Mint Authority:", result.mintAuthority);
    console.log("Freeze Authority:", result.freezeAuthority);

    if (result.mintAuthority || result.freezeAuthority) {
      deleteToken.run(mint);

      console.log("❌ Токен удалён из базы: authority активна");

      return;
    }

    markPassed.run(new Date().toISOString(), mint);

    console.log("✅ Проверка безопасности пройдена");
    console.log("💾 В базе установлен статус: passed");

  } catch (error) {
    console.error(
      `⚠️ Ошибка проверки ${mint}:`,
      error instanceof Error ? error.message : error,
    );

    // При ошибке RPC токен остаётся в базе со статусом pending.
  }
}
