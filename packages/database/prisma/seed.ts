import { createDatabaseClient } from "../src/index.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL ausente. Copie .env.example para .env.");
}

const prisma = createDatabaseClient(connectionString);

async function main() {
  // Idempotente: upsert, nunca create puro.
  //
  // Nao criamos usuario nem organizacao aqui de proposito. A senha e hasheada
  // pelo proprio Better-Auth (scrypt); um `account.password` inserido a mao
  // gera um usuario que nunca loga. E a organizacao nasce pelo endpoint
  // /api/auth/organization/create, que tambem cria o Member owner — fazer isso
  // no seed significaria reimplementar a regra e ver as duas divergirem.
  //
  // Fluxo correto: /sign-up -> /onboarding -> a org existe.
  console.log("[seed] nada a semear.");
  console.log("[seed] crie usuario e organizacao em http://localhost:3004/sign-up");
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (e: unknown) => {
    console.error("[seed] falhou:", e);
    await prisma.$disconnect();
    process.exit(1);
  });
