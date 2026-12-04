import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const NOTE_CATEGORIES = ["call", "meeting", "follow_up", "pricing", "general"] as const;
const NOTE_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;
const NOTE_PREFIX = "note:";

const NoteCategorySchema = z.enum(NOTE_CATEGORIES);

const NoteSummarySchema = z.object({
  id: z.string(),
  account: z.string(),
  category: NoteCategorySchema,
  title: z.string(),
  createdAt: z.string(),
});

const NoteSchema = NoteSummarySchema.extend({
  content: z.string(),
});

type NoteCategory = z.infer<typeof NoteCategorySchema>;
type NoteSummary = z.infer<typeof NoteSummarySchema>;
type Note = z.infer<typeof NoteSchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function noteUri(id: string): string {
  return `note://${id}`;
}

function createNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function formatNoteText(note: Note): string {
  return `[${note.id}] ${note.account} (${note.category}) — ${note.title}\nCreated: ${note.createdAt}\n\n${note.content}`;
}

/**
 * List note summaries from Workers KV using metadata, applying optional filters
 * across KV pages until `limit` matches are collected or KV listing completes.
 */
async function listNotesFromKv(
  notesKv: KVNamespace,
  options: {
    category?: NoteCategory;
    account?: string;
    limit: number;
    cursor?: string;
  },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const normalizedAccount = options.account?.toLowerCase();
  const collected: NoteSummary[] = [];
  let currentCursor = options.cursor;
  let nextCursor: string | null = null;

  for (let page = 0; page < 10; page++) {
    const listed = await notesKv.list<NoteSummary>({
      prefix: NOTE_PREFIX,
      limit: options.category || normalizedAccount ? 100 : options.limit,
      cursor: currentCursor,
    });

    for (const key of listed.keys) {
      let summary = key.metadata;
      if (!summary) {
        const full = await notesKv.get<Note>(key.name, "json");
        if (!full) continue;
        summary = {
          id: full.id,
          account: full.account,
          category: full.category,
          title: full.title,
          createdAt: full.createdAt,
        };
      }

      if (options.category && summary.category !== options.category) {
        continue;
      }
      if (normalizedAccount && !summary.account.toLowerCase().includes(normalizedAccount)) {
        continue;
      }

      collected.push(summary);
      if (collected.length >= options.limit) {
        break;
      }
    }

    if (listed.list_complete || collected.length >= options.limit) {
      nextCursor = listed.list_complete ? null : listed.cursor;
      break;
    }

    currentCursor = listed.cursor;
  }

  return { notes: collected, nextCursor };
}

/**
 * Factory invoked per incoming MCP request so no server or transport state
 * is ever shared across concurrent requests in module scope.
 */
function createMcpServer(
  notesKv: KVNamespace,
  onNotesChanged: () => void,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  // ---------------------------------------------------------------------------
  // Tools (model-controlled)
  // ---------------------------------------------------------------------------

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List saved Stockroom account notes from Workers KV with optional category or account filters. Returns note IDs, accounts, categories, titles, and timestamps, but not full note content (use get_note with an ID to read the full body).",
      inputSchema: z.object({
        category: NoteCategorySchema.optional().describe(
          "Optional category filter: 'call', 'meeting', 'follow_up', 'pricing', or 'general'.",
        ),
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional case-insensitive account name filter, e.g. 'Karachi Foods'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return (1 to 50, defaults to 20)."),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe("Pagination cursor returned by a previous list_notes call."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        totalReturned: z.number().int(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, account, limit, cursor }) => {
      const { notes, nextCursor } = await listNotesFromKv(notesKv, {
        category,
        account,
        limit,
        cursor,
      });

      const structured = {
        notes,
        totalReturned: notes.length,
        nextCursor,
      };

      const summaryText =
        notes.length === 0
          ? "No matching account notes found. Use create_note to save a new note."
          : `Found ${notes.length} account note(s):\n${notes
              .map((n) => `- [${n.id}] (${n.category}) ${n.account}: ${n.title}`)
              .join("\n")}`;

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Retrieve the full record and body content of a single Stockroom account note by its ID. Does not search by account or title (use list_notes first to find the note ID).",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .regex(
            NOTE_ID_REGEX,
            "Note ID must be 4-64 alphanumeric, underscore, or hyphen characters (e.g. 'note_a1b2c3d4e5f6').",
          )
          .describe("The exact note ID returned by list_notes or create_note."),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Get Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await notesKv.get<Note>(noteKey(id), "json");
      if (!note) {
        return toolError(
          `Note "${id}" was not found. Call list_notes to see available note IDs.`,
        );
      }

      return {
        content: [{ type: "text", text: formatNoteText(note) }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and persist a new Stockroom customer account note in Workers KV. Use this when a user asks to log a call, meeting, pricing request, or follow-up for an account. Returns the generated note ID and saved note.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1, "Account name must not be empty.")
          .max(100, "Account name must be 100 characters or fewer.")
          .describe("Customer or prospect company name, e.g. 'Karachi Foods'."),
        category: NoteCategorySchema.default("general").describe(
          "Note category: 'call', 'meeting', 'follow_up', 'pricing', or 'general'. Defaults to 'general'.",
        ),
        title: z
          .string()
          .trim()
          .min(1, "Title must not be empty.")
          .max(120, "Title must be 120 characters or fewer.")
          .describe("Short summary headline for the note."),
        content: z
          .string()
          .trim()
          .min(1, "Content must not be empty.")
          .max(2000, "Content must be 2000 characters or fewer.")
          .describe("Full note details, action items, or context."),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, category, title, content }) => {
      const note: Note = {
        id: createNoteId(),
        account,
        category,
        title,
        content,
        createdAt: new Date().toISOString(),
      };

      const metadata: NoteSummary = {
        id: note.id,
        account: note.account,
        category: note.category,
        title: note.title,
        createdAt: note.createdAt,
      };

      await notesKv.put(noteKey(note.id), JSON.stringify(note), { metadata });
      onNotesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note ${note.id} (${noteUri(note.id)}) for ${note.account} (${note.category}): "${note.title}".`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom account note by its ID. Requires an exact note ID (call list_notes first if you only have an account name or title). This action cannot be undone.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .regex(
            NOTE_ID_REGEX,
            "Note ID must be 4-64 alphanumeric, underscore, or hyphen characters.",
          )
          .describe("The exact note ID to delete."),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
        title: z.string(),
      }),
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const existing = await notesKv.get<Note>(key, "json");
      if (!existing) {
        return toolError(
          `Cannot delete: note "${id}" was not found. Call list_notes to verify existing note IDs.`,
        );
      }

      await notesKv.delete(key);
      onNotesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Deleted note ${id} ("${existing.title}" for ${existing.account}).`,
          },
        ],
        structuredContent: {
          deleted: true,
          id,
          title: existing.title,
        },
      };
    },
  );

  // ---------------------------------------------------------------------------
  // Resources (application / user-controlled)
  // ---------------------------------------------------------------------------

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const { notes } = await listNotesFromKv(notesKv, { limit: 100 });
      return {
        resources: notes.map((note) => ({
          uri: noteUri(note.id),
          name: `${note.account} — ${note.title}`,
          title: note.title,
          description: `[${note.category}] Account note for ${note.account} (created ${note.createdAt})`,
          mimeType: "text/plain",
        })),
      };
    },
    complete: {
      id: async (value) => {
        const { notes } = await listNotesFromKv(notesKv, { limit: 100 });
        return notes
          .map((note) => note.id)
          .filter((id) => id.startsWith(value));
      },
    },
  });

  server.registerResource(
    "account-note",
    noteTemplate,
    {
      title: "Stockroom Account Note",
      description: "Read a saved Stockroom customer account note by ID.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!rawId || !NOTE_ID_REGEX.test(rawId)) {
        throw new ResourceNotFoundError(uri.href, `Invalid note URI: ${uri.href}`);
      }

      const note = await notesKv.get<Note>(noteKey(rawId), "json");
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note "${rawId}" was not found in Workers KV.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(note),
          },
        ],
      };
    },
  );

  // ---------------------------------------------------------------------------
  // Prompts (user-controlled)
  // ---------------------------------------------------------------------------

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Prepare a concise manager summary of Stockroom account notes, optionally filtered by a tag (category or account).",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Optional category ('call', 'meeting', 'follow_up', 'pricing', 'general') or account/topic tag to focus on.",
          ),
      }),
    },
    ({ tag }) => {
      const filterLine = tag
        ? `Focus on notes matching the tag or category "${tag}".`
        : "Include all recent account notes across categories.";

      return {
        description: "Summarize Stockroom customer account notes for a sales manager.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Prepare a clear, manager-ready summary of our Stockroom account notes.",
                filterLine,
                "First check any note://{id} resources already attached in context; then call list_notes (and get_note for any note whose full body is needed) so nothing is missed.",
                "Group the summary by customer account, highlight open follow-ups or pricing requests with due dates, and list each referenced note ID.",
              ].join("\n\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(
  () => createMcpServer(env.NOTES, () => mcpHandler.notify.resourcesChanged()),
  {
    route: "/mcp",
  },
);

export default {
  fetch(request, _env, ctx) {
    return mcpHandler(request, _env, ctx);
  },
} satisfies ExportedHandler<Env>;
