import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

if (!process.env.VITEST) {
  const envFiles = ['.env', '.env.local', '../../.env', '../../.env.local'];
  for (const file of envFiles) {
    dotenv.config({ path: path.resolve(process.cwd(), file) });
  }
}

/**
 * Produção e desenvolvimento exigem a variável. O fallback público foi removido
 * para não criptografar token com uma chave conhecida. Só o Vitest recebe uma chave de teste.
 */
export function resolveOAuthEncryptionKey(value: string | undefined, vitest: boolean): string {
  const provided = value?.trim() ?? '';
  if (/^[0-9a-fA-F]{64}$/.test(provided)) return provided;
  if (vitest) return 'f'.repeat(64);
  throw new Error(
    'OAUTH_ENCRYPTION_KEY ausente ou inválida. Defina 64 caracteres hex (32 bytes) antes de iniciar a API.'
  );
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://bling_hub:bling_hub_dev@localhost:5432/bling_sync_hub'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  SESSION_COOKIE_NAME: z.string().min(1).default('bling_hub_sid'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24),
  SESSION_COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  OAUTH_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'OAUTH_ENCRYPTION_KEY deve conter 64 caracteres hex (32 bytes)'),
  ENABLE_LIVE_PUBLISHING: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  /** 0 = nenhum produto enfileirado por lote/cron (contenção de custo). */
  AI_BATCH_SIZE: z.coerce.number().int().min(0).max(10000).default(200),
  /** Hard cap diário do Gemini (dia do Pacífico, como a cota do Google). Contador no Redis. */
  AI_DAILY_CALL_LIMIT: z.coerce.number().int().min(0).default(3000),
  AI_DAILY_TOKEN_LIMIT: z.coerce.number().int().min(0).default(5_000_000),
  /** Estimativa de custo (ajuste pela fatura do AI Studio). Batch API cobra metade. */
  AI_PRICE_INPUT_USD_PER_MTOK: z.coerce.number().min(0).default(0.1),
  AI_PRICE_OUTPUT_USD_PER_MTOK: z.coerce.number().min(0).default(0.4),
  AI_USD_BRL: z.coerce.number().positive().default(5.5),
  /** Lotes com mais produtos que isso vão pela Batch API (50% mais barata, assíncrona). */
  AI_BATCH_API_MIN: z.coerce.number().int().min(1).default(100),
  /** Produto com sugestão revisada (aprovada/rejeitada) nesse período não volta à IA. */
  AI_SUGGESTION_TTL_DAYS: z.coerce.number().int().min(0).default(30),
  AUTO_ENRICH_CRON: z.string().min(9).default('0 3,12 * * *'),
  /** Dias em que um par de duplicidade fechado com veredito não é reaberto pelo detector. */
  DEDUP_VERDICT_TTL_DAYS: z.coerce.number().int().min(0).max(3650).default(30),
  AUTO_ENRICH_DAILY: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
});

export type EnvConfig = z.infer<typeof envSchema>;

export const env: EnvConfig = envSchema.parse({
  ...process.env,
  OAUTH_ENCRYPTION_KEY: resolveOAuthEncryptionKey(process.env.OAUTH_ENCRYPTION_KEY, process.env.VITEST === 'true'),
});
