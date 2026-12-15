import { apiUrl } from "@/lib/env";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Cliente da API de negocio (/api/v1).
 *
 * credentials: "include" em TODA chamada — portas diferentes significam
 * cross-origin, e sem isso o cookie de sessao nao vai junto e tudo responde 401.
 */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body != null && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`${apiUrl}/api/v1${path}`, {
    ...init,
    credentials: "include",
    headers,
  });

  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // resposta sem corpo JSON
    }
    throw new ApiError(message, res.status);
  }

  // 204 nao tem corpo — res.json() lancaria.
  if (res.status === 204) return null as T;

  return res.json() as Promise<T>;
}
