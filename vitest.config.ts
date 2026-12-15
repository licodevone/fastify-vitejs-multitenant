import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/api/**/*.test.ts"],
    environment: "node",
    // Testes tocam o Postgres. Paralelismo cria corrida no mesmo banco.
    fileParallelism: false,
    hookTimeout: 30_000,
  },
});
