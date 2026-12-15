import type { paths } from "@modelos/api-contract";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/services/api";

export type Me = paths["/api/v1/me"]["get"]["responses"][200]["content"]["application/json"];
export type Role = NonNullable<Me["role"]>;

export function useMe() {
  const [data, setData] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api<Me>("/me"));
      setStatus(200);
    } catch (err) {
      setData(null);
      if (err instanceof ApiError) {
        setStatus(err.status);
        setError(err.message);
      } else {
        setStatus(null);
        setError("Falha ao carregar a sessao.");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  return { data, loading, error, status, refetch };
}
