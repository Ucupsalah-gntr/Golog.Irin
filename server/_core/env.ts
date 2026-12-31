function normalizeSupabaseUrl(value: string | undefined): string {
  const raw = value?.trim() ?? "";
  if (!raw) return "";

  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (url.username || url.password) return "";
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function isModernPublishableKey(value: string) {
  return value.startsWith("sb_publishable_");
}

const configuredSupabaseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL);
const fallbackSupabaseUrl = normalizeSupabaseUrl(process.env.VITE_SUPABASE_URL);

const serverPublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";
const vitePublishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";
const preferredPublishableKey = isModernPublishableKey(vitePublishableKey)
  ? vitePublishableKey
  : isModernPublishableKey(serverPublishableKey)
    ? serverPublishableKey
    : serverPublishableKey || vitePublishableKey;

// Secret/service-role keys are server-only. Never prefix these with VITE_.
const supabaseSecretKey =
  process.env.SUPABASE_SECRET_KEY?.trim() ||
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  "";

export const ENV = {
  databaseUrl: process.env.DATABASE_URL ?? "",
  supabaseUrl: configuredSupabaseUrl || fallbackSupabaseUrl,
  supabasePublishableKey: preferredPublishableKey,
  supabaseSecretKey,
  isProduction: process.env.NODE_ENV === "production",
};
