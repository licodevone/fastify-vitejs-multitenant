import { Link } from "react-router";
import { buttonVariants } from "@/components/ui/button";
import { apiUrl } from "@/lib/env";
import { cn } from "@/lib/utils";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-8 px-6 text-center">
      <div className="space-y-3">
        <h1 className="text-4xl font-semibold tracking-tight">projeto-multitenant</h1>
        <p className="text-muted-foreground">
          Modelo multitenant com Fastify, Vite, Prisma e Better Auth
        </p>
      </div>

      <div className="flex gap-3">
        <Link to="/sign-in" className={cn(buttonVariants())}>
          Entrar
        </Link>
        <Link to="/sign-up" className={cn(buttonVariants({ variant: "outline" }))}>
          Criar conta
        </Link>
      </div>

      <a
        href={`${apiUrl}/docs`}
        target="_blank"
        rel="noreferrer"
        className="text-sm text-muted-foreground underline underline-offset-4"
      >
        Documentação da API
      </a>
    </main>
  );
}
