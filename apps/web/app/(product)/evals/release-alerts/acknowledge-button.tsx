"use client";

import { useFormStatus } from "react-dom";

export function AcknowledgeButton({ release }: { release: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-label={`Acknowledge alert for ${release}`}
      className="inline-flex min-h-9 items-center rounded-md bg-foreground px-3 text-sm font-medium text-background disabled:opacity-60">
      {pending ? "Acknowledging…" : "Acknowledge alert"}
    </button>
  );
}
