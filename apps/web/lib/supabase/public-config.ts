export type SupabasePublicConfig = Readonly<{ url: string; key: string }>;

export function getSupabasePublicConfig(): SupabasePublicConfig | null {
  // Read only the public settings at runtime, even when Next builds the archive elsewhere.
  const env = process.env;
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return url && key ? { url, key } : null;
}
