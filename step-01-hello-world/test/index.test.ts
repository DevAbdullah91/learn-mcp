import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

/**
 * Send a JSON-RPC payload to /mcp and parse either JSON or SSE response frames.
 */
async function postMcp(payload: Record<string, unknown>): Promise<JsonRpcResponse> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
  });

  if (response.status !== 200) {
    const errorBody = await response.text();
    throw new Error(`Expected 200 from /mcp, got ${response.status}: ${errorBody}`);
  }
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("application/json")) {
    return (await response.json()) as JsonRpcResponse;
  }

  // Streamable HTTP may return text/event-stream with `data: <json>` lines.
  const bodyText = await response.text();
  const dataLines = bodyText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0 && line !== "[DONE]");

  const lastFrame = dataLines.at(-1);
  if (!lastFrame) {
    throw new Error(`Expected JSON-RPC data frame in SSE response, got: ${bodyText}`);
  }
  return JSON.parse(lastFrame) as JsonRpcResponse;
}

describe("learn-mcp-step-01", () => {
  it("lists greet and get_time tools", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    expect(res.error).toBeUndefined();
    const names = res.result?.tools?.map((t) => t.name) ?? [];
    expect(names).toEqual(expect.arrayContaining(["greet", "get_time"]));
  });

  it("handles 20 concurrent greet requests without cross-request state bleed", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `StockroomUser-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, idx) =>
        postMcp({
          jsonrpc: "2.0",
          id: `greet-${idx + 1}`,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        }),
      ),
    );

    responses.forEach((res, idx) => {
      const expectedName = names[idx]!;
      expect(res.id).toBe(`greet-${idx + 1}`);
      expect(res.error).toBeUndefined();
      expect(res.result?.isError).not.toBe(true);
      const text = res.result?.content?.[0]?.text ?? "";
      expect(text).toContain(`Hello, ${expectedName}!`);
      expect(res.result?.structuredContent).toEqual({
        greeting: `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
      });
    });
  });

  it("returns current time in UTC by default and validates IANA timezones", async () => {
    const utcRes = await postMcp({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: {},
      },
    });
    expect(utcRes.error).toBeUndefined();
    expect(utcRes.result?.structuredContent?.timezone).toBe("UTC");

    const karachiRes = await postMcp({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Asia/Karachi" },
      },
    });
    expect(karachiRes.error).toBeUndefined();
    expect(karachiRes.result?.structuredContent?.timezone).toBe("Asia/Karachi");

    const invalidRes = await postMcp({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Mars/Olympus_Mons" },
      },
    });
    expect(invalidRes.error).toBeUndefined();
    expect(invalidRes.result?.isError).toBe(true);
    expect(invalidRes.result?.content?.[0]?.text).toContain("Invalid IANA timezone");
  });

  it("returns 404 on non-/mcp routes", async () => {
    const response = await SELF.fetch("http://localhost/health");
    expect(response.status).toBe(404);
  });
});
