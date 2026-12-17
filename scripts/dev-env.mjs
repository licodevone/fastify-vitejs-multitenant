import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const envFile = new URL("../.env", import.meta.url);

if (!existsSync(envFile)) {
  const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  const secret = randomBytes(32).toString("base64");
  const content = example.replace(/^BETTER_AUTH_SECRET=.*$/m, `BETTER_AUTH_SECRET="${secret}"`);

  try {
    writeFileSync(envFile, content, { flag: "wx", mode: 0o600 });
    console.log("Arquivo .env local criado.");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
