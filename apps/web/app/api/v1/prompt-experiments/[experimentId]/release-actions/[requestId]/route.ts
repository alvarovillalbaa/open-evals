import { handlePromptReleaseAction } from "@/lib/prompt-release-actions";

type Context = { params: Promise<{ experimentId: string; requestId: string }> };

export function GET(request: Request, { params }: Context) {
  return handlePromptReleaseAction(request, params);
}

export function POST(request: Request, { params }: Context) {
  return handlePromptReleaseAction(request, params);
}
