import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
    contents?: Array<{ uri: string; text?: string; mimeType?: string }>;
    prompts?: Array<{ name: string; arguments?: Array<{ name: string; required?: boolean }> }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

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

describe("learn-mcp-step-03 resources and prompts", () => {
  it("lists note://{id} resource template, publishes created notes as resources, and cleans up on delete", async () => {
    const templatesRes = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/templates/list",
      params: {},
    });
    expect(templatesRes.error).toBeUndefined();
    expect(templatesRes.result?.resourceTemplates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uriTemplate: "note://{id}",
          name: "account-note",
        }),
      ]),
    );

    const createRes = await postMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          category: "pricing",
          title: "Wholesale price list follow-up",
          content: "Ali requested the Q4 wholesale price list by Friday afternoon.",
        },
      },
    });
    const noteId = (createRes.result?.structuredContent?.note as { id: string }).id;
    const expectedUri = `note://${noteId}`;

    const listRes = await postMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/list",
      params: {},
    });
    expect(listRes.error).toBeUndefined();
    expect(listRes.result?.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: expectedUri,
          mimeType: "text/plain",
        }),
      ]),
    );

    const readRes = await postMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    expect(readRes.error).toBeUndefined();
    expect(readRes.result?.contents?.[0]?.uri).toBe(expectedUri);
    expect(readRes.result?.contents?.[0]?.text).toContain("Ali requested the Q4 wholesale price list");

    await postMcp({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });

    const missingRead = await postMcp({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    expect(missingRead.error).toBeDefined();
    expect(missingRead.error?.message).toContain("not found");
  });

  it("exposes summarize_notes prompt with optional tag argument", async () => {
    const promptsList = await postMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "prompts/list",
      params: {},
    });
    expect(promptsList.error).toBeUndefined();
    expect(promptsList.result?.prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "summarize_notes",
        }),
      ]),
    );

    const defaultPrompt = await postMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: {},
      },
    });
    expect(defaultPrompt.error).toBeUndefined();
    expect(defaultPrompt.result?.messages?.[0]?.role).toBe("user");
    expect(defaultPrompt.result?.messages?.[0]?.content.text).toContain("list_notes");
    expect(defaultPrompt.result?.messages?.[0]?.content.text).toContain("note://{id}");

    const taggedPrompt = await postMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: { tag: "pricing" },
      },
    });
    expect(taggedPrompt.error).toBeUndefined();
    expect(taggedPrompt.result?.messages?.[0]?.content.text).toContain('"pricing"');
  });

  it("returns 404 on non-/mcp routes", async () => {
    const response = await SELF.fetch("http://localhost/unknown");
    expect(response.status).toBe(404);
  });
});
