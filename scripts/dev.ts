import "dotenv/config";
import { spawn, spawnSync } from "node:child_process";

const windows = process.platform === "win32";
const command = windows ? "cmd.exe" : "pnpm";
const argumentsPrefix = windows ? ["/d", "/c", "pnpm"] : [];
const database = spawnSync(command, [...argumentsPrefix, "dev:db"], { stdio: "inherit" });

if (database.status !== 0) {
  console.error("O PostgreSQL não ficou disponível. Confira o Docker e a porta 5455.");
  process.exit(database.status ?? 1);
}

const apps = ["dev:backend", "dev:frontend"].map((script) =>
  spawn(command, [...argumentsPrefix, script], { stdio: "inherit", detached: !windows }),
);

function shutdown(code: number): void {
  for (const app of apps) {
    if (!app.pid || app.exitCode !== null || app.signalCode !== null) continue;

    if (windows) {
      spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-app.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

for (const app of apps) {
  app.on("exit", (code) => shutdown(code ?? 1));
  app.on("error", (error) => {
    console.error(error.message);
    shutdown(1);
  });
}
