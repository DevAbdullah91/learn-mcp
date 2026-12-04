import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ANTI-PATTERN #1: Module-level in-memory state disappears or diverges across Worker isolates.
const inMemoryNotes = new Map<string, Record<string, unknown>>();

/**
 * Deliberately poorly designed tool kept separate from src/index.ts for comparison.
 * See COMPARISON.md for why each choice causes wrong model calls and failures.
 */
export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    // ANTI-PATTERN #2: Vague name and missing description; mixes read, write, and delete in one tool.
    "do_note",
    {
      // ANTI-PATTERN #3: Loose schema with no enums, bounds, required fields, or .describe() hints.
      inputSchema: z.object({
        action: z.string().optional(),
        data: z.any().optional(),
        id: z.string().optional(),
      }),
      // ANTI-PATTERN #4: Missing outputSchema and missing annotations (readOnlyHint / destructiveHint).
    },
    async ({ action, data, id }) => {
      // ANTI-PATTERN #5: Throws opaque errors instead of returning recoverable isError guidance.
      if (action === "add") {
        const key = String(Date.now());
        inMemoryNotes.set(key, { data });
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "remove") {
        if (!id || !inMemoryNotes.has(id)) {
          throw new Error("Bad request");
        }
        inMemoryNotes.delete(id);
        return { content: [{ type: "text", text: "ok" }] };
      }

      throw new Error("Invalid");
    },
  );
}
