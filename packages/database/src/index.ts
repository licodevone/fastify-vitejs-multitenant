import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../generated/prisma/client.js";

export function createDatabaseClient(
  connectionString: string,
  log: Prisma.LogLevel[] = [],
): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
    log,
  });
}
