import { useState } from "react";
import { useNavigate } from "react-router";
import { organization } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export default function OnboardingPage() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [createdOrgId, setCreatedOrgId] = useState<string | null>(null);

  async function handleSubmit() {
    if (loading) return;
    setError(null);

    if (name.trim().length < 2) {
      setError("Informe o nome da organização.");
      return;
    }

    setLoading(true);

    try {
      let organizationId = createdOrgId;
      if (!organizationId) {
        const slug = `${slugify(name)}-${Math.random().toString(36).slice(2, 6)}`;
        const { data, error: orgError } = await organization.create({ name: name.trim(), slug });
        if (orgError || !data) {
          setError(orgError?.message ?? "Não foi possível criar a organização.");
          return;
        }
        organizationId = data.id;
        setCreatedOrgId(organizationId);
      }

      const { error: activationError } = await organization.setActive({ organizationId });
      if (activationError) {
        setError(activationError.message ?? "Não foi possível ativar a organização.");
        return;
      }
      void navigate("/dashboard");
    } catch {
      setError("Não foi possível concluir a configuração da organização.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-dvh items-center justify-center px-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-xl">Sua organização</CardTitle>
          <CardDescription>
            Crie uma organização para acessar o painel.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="org">Nome</Label>
              <Input
                id="org"
                value={name}
                readOnly={createdOrgId !== null}
                onChange={(e) => setName(e.target.value)}
                placeholder="Minha Empresa"
                required
                autoFocus
              />
            </div>

            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? "Aguarde..." : createdOrgId ? "Ativar organização" : "Criar organização"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
