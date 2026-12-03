import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenEvalsClient, startTrace } from "../src/index";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sdk", () => {
  it("starts canonical traces without network access", () => {
    expect(startTrace({ id: "sdk-trace", spans: [] }).externalTraceId).toBe("sdk-trace");
  });

  it("flushes caller trace and span identities from the latest buffered trace", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", send);
    const client = new OpenEvalsClient({ endpoint: "https://fixture.invalid" });
    const startedAt = "2026-11-20T09:26:04.123456Z";
    const trace = client.startTrace({ traceId: "run-1", startedAt });
    const updated = client.startSpan(trace, { spanId: "step-1", startTime: startedAt });

    expect(updated.externalTraceId).toBe("run-1");
    expect(await client.flush()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe("https://fixture.invalid/api/v1/traces/batch");
    const [payload] = JSON.parse(String(options.body));
    expect(payload).toMatchObject({ traceId: "run-1", startedAt,
      spans: [{ spanId: "step-1", startTime: startedAt }] });
    expect(payload).not.toHaveProperty("ingestedAt");
  });
});
