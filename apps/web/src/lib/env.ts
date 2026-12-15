const configuredApiUrl = import.meta.env.VITE_API_URL?.trim();

export const apiUrl = (configuredApiUrl || "http://localhost:4953").replace(/\/+$/, "");
