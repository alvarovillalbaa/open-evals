"use client";

import { createBrowserClient } from "@supabase/ssr";
import type { SupabasePublicConfig } from "./public-config";

export function getSupabaseBrowserClient(config: SupabasePublicConfig | null) {
  return config ? createBrowserClient(config.url, config.key) : null;
}
