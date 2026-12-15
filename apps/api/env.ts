import "dotenv/config";
import { z } from "zod";

// Unico lugar do backend onde process.env pode ser lido.
// Falha rapido: um env errado quebra no boot, nao no primeiro request.
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL e obrigatoria"),
  BACKEND_PORT: z.coerce.number().int().positive().default(4953),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET precisa de pelo menos 32 caracteres (openssl rand -base64 32)"),
  BETTER_AUTH_URL: z.url(),
  CORS_ORIGIN: z.url(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Variaveis de ambiente invalidas:");
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
