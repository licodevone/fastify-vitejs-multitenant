import { loadEnvFile } from 'node:process';
import pg from 'pg';
import { buildApp } from './app.mjs';
import { migrate } from './platform/store.mjs';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

if (process.env.ERP_DEMO_MODE !== '1' || process.env.NODE_ENV === 'production') {
  throw new Error('A aplicação local exige ERP_DEMO_MODE=1 e usa somente usuários de demonstração.');
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('Defina DATABASE_URL para o banco de demonstração.');
const databaseUrl = new URL(connectionString);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname) || databaseUrl.pathname !== '/erp_local') {
  throw new Error('Use um banco local dedicado e denominado erp_local.');
}

const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
const app = buildApp({ pool, logger: true, operationalMetricsRetentionDays: process.env.ERP_METRICS_RETENTION_DAYS });
app.addHook('onClose', () => pool.end());

try {
  await migrate(pool);
  await app.listen({ host: '127.0.0.1', port: Number(process.env.ERP_PORT ?? 4960) });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close(); });
