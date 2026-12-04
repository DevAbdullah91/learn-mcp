import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;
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

describe("learn-mcp-step-02 notes tools", () => {
  it("lists all four notes tools with expected safety annotations", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    expect(res.error).toBeUndefined();
    const tools = res.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()]).toEqual(
      expect.arrayContaining(["list_notes", "get_note", "create_note", "delete_note"]),
    );
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists, filters, reads, and deletes notes via Workers KV", async () => {
    const createCall = await postMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          category: "pricing",
          title: "Send Q4 wholesale price list",
          content: "Called Ali at Karachi Foods; requested wholesale price list by Friday.",
        },
      },
    });

    expect(createCall.error).toBeUndefined();
    const createdNote = createCall.result?.structuredContent?.note as {
      id: string;
      account: string;
      category: string;
      title: string;
      content: string;
    };
    expect(createdNote.id).toMatch(/^note_/);
    expect(createdNote.account).toBe("Karachi Foods");

    await postMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Lahore Grocers",
          category: "call",
          title: "Introductory call",
          content: "Spoke with Sara about Stockroom inventory sync.",
        },
      },
    });

    const filteredList = await postMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: {
          category: "pricing",
          account: "karachi",
        },
      },
    });

    const filteredNotes = filteredList.result?.structuredContent?.notes as Array<{ id: string }>;
    expect(filteredNotes).toHaveLength(1);
    expect(filteredNotes[0]?.id).toBe(createdNote.id);

    const fetched = await postMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });
    const fetchedNote = fetched.result?.structuredContent?.note as { content: string };
    expect(fetchedNote.content).toContain("Karachi Foods");

    const deleted = await postMcp({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: createdNote.id },
      },
    });
    expect(deleted.result?.structuredContent).toEqual({
      deleted: true,
      id: createdNote.id,
      title: "Send Q4 wholesale price list",
    });

    const afterDelete = await postMcp({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: createdNote.id },
      },
    });
    expect(afterDelete.result?.isError).toBe(true);
    expect(afterDelete.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("returns recoverable errors for missing notes and supports concurrent creates", async () => {
    const missingDelete = await postMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: "note_does_not_exist" },
      },
    });
    expect(missingDelete.error).toBeUndefined();
    expect(missingDelete.result?.isError).toBe(true);
    expect(missingDelete.result?.content?.[0]?.text).toContain("list_notes");

    const concurrentCreates = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        postMcp({
          jsonrpc: "2.0",
          id: `concurrent-${idx}`,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: {
              account: `Account-${idx}`,
              category: "follow_up",
              title: `Follow up #${idx}`,
              content: `Detail for account ${idx}`,
            },
          },
        }),
      ),
    );

    const createdIds = new Set(
      concurrentCreates.map(
        (res) => (res.result?.structuredContent?.note as { id: string }).id,
      ),
    );
    expect(createdIds.size).toBe(10);
  });
});
