import { pumpSdk } from "../connections/connect_pump_sdk.js";

const CACHE_TTL_MS = 30 * 60 * 1000;

type Global = Awaited<ReturnType<typeof pumpSdk.fetchGlobal>>;
type FeeConfig = Awaited<ReturnType<typeof pumpSdk.fetchFeeConfig>>;

let globalCache: {
  data: Global;
  expiresAt: number;
} | null = null;

let feeConfigCache: {
  data: FeeConfig;
  expiresAt: number;
} | null = null;

// Защита от одновременных одинаковых запросов
let globalPromise: Promise<Global> | null = null;
let feeConfigPromise: Promise<FeeConfig> | null = null;

export async function getCachedGlobal(): Promise<Global> {
  if (globalCache && Date.now() < globalCache.expiresAt) {
    return globalCache.data;
  }

  if (!globalPromise) {
    globalPromise = pumpSdk
      .fetchGlobal()
      .then((data) => {
        globalCache = {
          data,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };

        return data;
      })
      .finally(() => {
        globalPromise = null;
      });
  }

  return globalPromise;
}

export async function getCachedFeeConfig(): Promise<FeeConfig> {
  if (feeConfigCache && Date.now() < feeConfigCache.expiresAt) {
    return feeConfigCache.data;
  }

  if (!feeConfigPromise) {
    feeConfigPromise = pumpSdk
      .fetchFeeConfig()
      .then((data) => {
        feeConfigCache = {
          data,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };

        return data;
      })
      .finally(() => {
        feeConfigPromise = null;
      });
  }

  return feeConfigPromise;
}
