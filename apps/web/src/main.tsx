import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router";
import DashboardPage from "@/pages/dashboard";
import HomePage from "@/pages/home";
import OnboardingPage from "@/pages/onboarding";
import SignInPage from "@/pages/sign-in";
import SignUpPage from "@/pages/sign-up";
import "./globals.css";

const root = document.getElementById("root");
if (!root) throw new Error("Elemento raiz ausente.");

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/sign-in" element={<SignInPage />} />
        <Route path="/sign-up" element={<SignUpPage />} />
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route
          path="*"
          element={
            <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6">
              <h1 className="text-xl font-semibold">Página não encontrada</h1>
              <Link to="/" className="underline underline-offset-4">Voltar ao início</Link>
            </main>
          }
        />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
