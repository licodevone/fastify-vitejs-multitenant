import { useState } from "react";
import { organization } from "@/lib/auth-client";
import type { Me } from "@/hooks/use-me";

/**
 * Troca a organizacao ativa.
 *
 * A troca acontece no BACKEND (set-active grava activeOrganizationId na
 * sessao). Este select nao "filtra" nada no cliente — se filtrasse, o dado
 * das outras orgs ja teria vindo pela rede, o que e exatamente o vazamento
 * que o modelo existe para impedir.
 */
export function OrgSwitcher({ me, onSwitched }: { me: Me; onSwitched: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (me.organizations.length <= 1) return null;

  async function handleChange(organizationId: string) {
    setBusy(true);
    setError(null);
    try {
      const { error: switchError } = await organization.setActive({ organizationId });
      if (switchError) {
        setError(switchError.message ?? "Falha ao trocar de organização.");
        return;
      }
      await onSwitched();
    } catch {
      setError("Falha ao trocar de organização.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-1">
      <select
        aria-label="Organização ativa"
        disabled={busy}
        value={me.organization?.id ?? ""}
        onChange={(e) => void handleChange(e.target.value)}
        className="h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        {me.organizations.map((org) => (
          <option key={org.id} value={org.id}>
            {org.name} ({org.role})
          </option>
        ))}
      </select>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
