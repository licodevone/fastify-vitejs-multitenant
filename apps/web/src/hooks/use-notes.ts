import type { paths } from "@modelos/api-contract";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/services/api";

type NotesRoute = paths["/api/v1/notes"];
type NotesResponse = NotesRoute["get"]["responses"][200]["content"]["application/json"];
type CreateNoteRequest = NotesRoute["post"]["requestBody"]["content"]["application/json"];
type CreateNoteResponse = NotesRoute["post"]["responses"][201]["content"]["application/json"];

/**
 * Repare no que NAO existe aqui: organizationId.
 * O frontend nunca informa o tenant — ele sai da sessao, no backend.
 */
export function useNotes() {
  const [notes, setNotes] = useState<NotesResponse["data"]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<NotesResponse>("/notes");
      setNotes(res.data);
    } catch {
      setError("Falha ao carregar as notas.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const create = useCallback(
    async (title: string, content: string) => {
      const body: CreateNoteRequest = { title, content };
      await api<CreateNoteResponse>("/notes", {
        method: "POST",
        body: JSON.stringify(body),
      });
      await refetch();
    },
    [refetch],
  );

  const remove = useCallback(
    async (id: string) => {
      await api<null>(`/notes/${id}`, { method: "DELETE" });
      await refetch();
    },
    [refetch],
  );

  return { notes, loading, error, create, remove };
}
