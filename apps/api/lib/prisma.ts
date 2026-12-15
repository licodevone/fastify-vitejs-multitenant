import { createDatabaseClient } from "@modelos/database";
import { env } from "../env.js";

export const prisma = createDatabaseClient(
  env.DATABASE_URL,
  env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
);

export type Prisma = typeof prisma;
