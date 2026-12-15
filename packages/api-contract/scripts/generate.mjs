import { mkdir, writeFile } from "node:fs/promises";
import openapiTS, { astToString } from "openapi-typescript";

const [endpoint] = process.argv.slice(2);
if (!endpoint) {
  throw new Error("Informe a URL do documento OpenAPI como primeiro argumento.");
}

const response = await fetch(endpoint);
if (!response.ok) {
  throw new Error(`Falha ao obter o OpenAPI (HTTP ${response.status}).`);
}

const document = await response.json();
const types = astToString(await openapiTS(document));
const typesDirectory = new URL("../src/", import.meta.url);
await mkdir(typesDirectory, { recursive: true });
await writeFile(new URL("../openapi.json", import.meta.url), JSON.stringify(document, null, 2) + "\n");
await writeFile(
  new URL("index.ts", typesDirectory),
  "// Gerado por openapi-typescript. Rode pnpm gen:api-types para atualizar.\n" + types,
);
