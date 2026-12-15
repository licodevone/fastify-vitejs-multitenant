import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../lib/prisma.js";

declare module "fastify" {
  interface FastifyInstance {
    prisma: Prisma;
  }
}

export default fp(async (app: FastifyInstance) => {
  await prisma.$connect();
  app.decorate("prisma", prisma);

  app.addHook("onClose", async () => {
    await prisma.$disconnect();
  });
}, { name: "prisma" });
