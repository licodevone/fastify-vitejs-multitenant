export function createMetrics() {
  const since = new Date().toISOString();
  const routes = new Map();

  return {
    observe(method, path, status, elapsedMs) {
      if (!path?.startsWith('/api/') || path === '/api/ops/metrics') return;
      const label = `${method} ${path}`;
      const current = routes.get(label) ?? { method, path, requests: 0, clientErrors: 0, serverErrors: 0, totalMs: 0, maxMs: 0 };
      current.requests += 1;
      if (status >= 400 && status < 500) current.clientErrors += 1;
      if (status >= 500) current.serverErrors += 1;
      current.totalMs += elapsedMs;
      current.maxMs = Math.max(current.maxMs, elapsedMs);
      routes.set(label, current);
    },
    snapshot() {
      return {
        since,
        routes: [...routes.values()].map(({ totalMs, maxMs, ...record }) => ({
          ...record,
          averageMs: Number((totalMs / record.requests).toFixed(2)),
          maxMs: Number(maxMs.toFixed(2)),
        })),
      };
    },
  };
}
