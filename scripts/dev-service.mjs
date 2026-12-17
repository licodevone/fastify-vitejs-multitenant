import { spawn, spawnSync } from "node:child_process";

const windows = process.platform === "win32";
const command = windows ? "cmd.exe" : "pnpm";
const prefix = windows ? ["/d", "/c", "pnpm"] : [];
const services = ["dev:backend", "dev:frontend"].map((script) =>
  spawn(command, [...prefix, script], { stdio: "inherit", detached: !windows }),
);

function shutdown(code) {
  for (const service of services) {
    if (!service.pid) continue;

    if (windows) {
      spawnSync("taskkill", ["/PID", String(service.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-service.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }

  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

for (const service of services) {
  service.on("exit", (code) => shutdown(code ?? 1));
  service.on("error", (error) => {
    console.error(error.message);
    shutdown(1);
  });
}
