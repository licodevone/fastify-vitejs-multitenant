import { createAuthClient } from "better-auth/react";
import { organizationClient } from "better-auth/client/plugins";
import { apiUrl } from "@/lib/env";

export const authClient = createAuthClient({
  baseURL: apiUrl,
  fetchOptions: { credentials: "include" },
  plugins: [organizationClient()],
});

export const {
  signIn,
  signUp,
  signOut,
  useSession,
  getSession,
  organization,
  useListOrganizations,
  useActiveOrganization,
} = authClient;
