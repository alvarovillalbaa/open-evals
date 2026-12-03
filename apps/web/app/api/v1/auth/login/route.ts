import { createServerClient } from "@supabase/ssr";
import { parseJsonWithUniqueKeys, readWorkspaceLoginCredentials, WORKSPACE_LOGIN_BODY_BYTES } from "@open-evals/core";
import { NextResponse } from "next/server";
import { InstructionRequestError, instructionJson, readInstructionJson } from "@/lib/instruction-request";
import { getSupabasePublicConfig } from "@/lib/supabase/public-config";

export async function POST(request: Request) {
  const config = getSupabasePublicConfig();
  if (process.env.AUTH_MODE !== "hosted" || !config) {
    return instructionJson({ error: "workspace_login_unavailable" }, 404);
  }
  if (request.headers.has("origin") || request.headers.has("sec-fetch-site") ||
      request.headers.has("cookie") || request.headers.has("authorization")) {
    return instructionJson({ error: "workspace_login_requires_cli_request" }, 403);
  }
  try {
    const body = await readInstructionJson(request, parseJsonWithUniqueKeys, WORKSPACE_LOGIN_BODY_BYTES);
    const credentials = readWorkspaceLoginCredentials(body);
    if (!credentials) return instructionJson({ error: "workspace_login_credentials_invalid" }, 400);

    const response = NextResponse.json({ authenticated: true }, { headers: { "Cache-Control": "no-store" } });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const provider = createServerClient(config.url, config.key, {
      global: { fetch: (input, init) => fetch(input, { ...init, redirect: "error", cache: "no-store", signal }) },
      cookies: {
        getAll: () => [],
        setAll: cookies => cookies.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, { ...options, httpOnly: true, secure: true });
        }),
      },
    });
    const { data, error } = await provider.auth.signInWithPassword(credentials);
    if (error?.status === 429) return instructionJson({ error: "workspace_login_rate_limited" }, 429);
    if (error && (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 422)) {
      return instructionJson({ error: "workspace_login_invalid_credentials" }, 401);
    }
    if (error || !data.session) return instructionJson({ error: "workspace_login_provider_unavailable" }, 502);

    const assurance = await provider.auth.mfa.getAuthenticatorAssuranceLevel(data.session.access_token);
    if (assurance.error || !assurance.data) {
      return instructionJson({ error: "workspace_login_provider_unavailable" }, 502);
    }
    if (assurance.data.nextLevel === "aal2" && assurance.data.currentLevel !== "aal2") {
      return instructionJson({ error: "workspace_login_mfa_required" }, 403);
    }
    // Keep cookies on this private response until the provider assurance check succeeds.
    if (!response.cookies.getAll().some(cookie => cookie.value)) {
      return instructionJson({ error: "workspace_login_cookie_unavailable" }, 502);
    }
    return response;
  } catch (error) {
    if (error instanceof InstructionRequestError) return instructionJson({ error: error.message }, error.status);
    return instructionJson({ error: "workspace_login_provider_unavailable" }, 502);
  }
}
