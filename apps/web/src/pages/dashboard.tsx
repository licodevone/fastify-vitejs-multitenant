import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { signOut } from "@/lib/auth-client";
import { useMe, type Role } from "@/hooks/use-me";
import { useNotes } from "@/hooks/use-notes";
import { OrgSwitcher } from "@/components/org-switcher";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export default function DashboardPage() {
  const navigate = useNavigate();
  const { data: me, loading, status, error, refetch } = useMe();
  const [signOutError, setSignOutError] = useState<string | null>(null);

  async function handleSignOut() {
    setSignOutError(null);
    try {
      const { error: authError } = await signOut();
      if (authError) {
        setSignOutError(authError.message ?? "Falha ao encerrar a sessão.");
        return;
      }
      void navigate("/sign-in", { replace: true });
    } catch {
      setSignOutError("Falha ao encerrar a sessão.");
    }
  }

  if (loading) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <p className="text-sm text-muted-foreground">Carregando...</p>
      </main>
    );
  }

  if (status === 401) return <Navigate to="/sign-in" replace />;
  if (!me) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6">
        <p role="alert" className="text-sm text-destructive">{error}</p>
        <Button variant="outline" onClick={() => void refetch()}>Tentar novamente</Button>
      </main>
    );
  }
  if (!me.organization) return <Navigate to="/onboarding" replace />;

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-6 py-12">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{me.organization.name}</h1>
          <p className="text-sm text-muted-foreground">
            {me.user.email} · papel: <strong>{me.role}</strong>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <OrgSwitcher me={me} onSwitched={refetch} />
          <Button variant="outline" size="sm" onClick={() => void handleSignOut()}>
            Sair
          </Button>
        </div>
      </header>
      {signOutError && <p role="alert" className="text-sm text-destructive">{signOutError}</p>}

      <NotesPanel key={me.organization.id} role={me.role} />
    </main>
  );
}

function NotesPanel({ role }: { role: Role | null }) {
  const { notes, loading, error, create, remove } = useNotes();
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function handleCreate() {
    if (!title.trim() || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await create(title.trim(), "");
      setTitle("");
    } catch {
      setActionError("Falha ao criar a nota.");
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove(id: string) {
    setActionError(null);
    try {
      await remove(id);
    } catch {
      setActionError("Falha ao remover a nota.");
    }
  }

  const canDelete = role === "owner" || role === "admin";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Notas</CardTitle>
        <CardDescription>Notas da organização ativa.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {role ? (
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreate();
            }}
          >
            <Input
              aria-label="Título da nota"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Nova nota..."
              maxLength={200}
            />
            <Button type="submit" disabled={saving || !title.trim()}>
              Criar
            </Button>
          </form>
        ) : null}

        {actionError && <p role="alert" className="text-sm text-destructive">{actionError}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {loading && <p role="status" className="text-sm text-muted-foreground">Carregando notas...</p>}

        {!loading && !error && notes.length === 0 && (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Nenhuma nota ainda.
          </p>
        )}
        {notes.length > 0 && (
          <ul className="divide-y">
            {notes.map((note) => (
              <li key={note.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{note.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {new Date(note.createdAt).toLocaleString("pt-BR")}
                  </p>
                </div>
                {canDelete ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleRemove(note.id)}
                    aria-label={`Remover ${note.title}`}
                  >
                    Remover
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
