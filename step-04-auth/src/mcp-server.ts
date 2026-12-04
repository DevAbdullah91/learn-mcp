import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type CallerIdentity } from "./auth";

const NOTE_CATEGORIES = ["call", "meeting", "follow_up", "pricing", "general"] as const;
const NOTE_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;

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

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

type NoteCategory = z.infer<typeof NoteCategorySchema>;
type NoteSummary = z.infer<typeof NoteSummarySchema>;
type Note = z.infer<typeof NoteSchema>;

export function userNotePrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

export function userNoteKey(orgId: string, userId: string, noteId: string): string {
  return `${userNotePrefix(orgId, userId)}${noteId}`;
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
 * List note summaries strictly within the caller's `org:<orgId>:user:<userId>:note:` prefix.
 */
async function listUserNotesFromKv(
  notesKv: KVNamespace,
  caller: CallerIdentity,
  options: {
    category?: NoteCategory;
    account?: string;
    limit: number;
    cursor?: string;
  },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const prefix = userNotePrefix(caller.orgId, caller.userId);
  const normalizedAccount = options.account?.toLowerCase();
  const collected: NoteSummary[] = [];
  let currentCursor = options.cursor;
  let nextCursor: string | null = null;

  for (let page = 0; page < 10; page++) {
    const listed = await notesKv.list<NoteSummary>({
      prefix,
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
 * Create a fresh, caller-scoped McpServer for one authenticated request.
 * Identity (orgId, userId, role) always comes from the verified caller object,
 * never from tool/resource arguments.
 */
export function createAuthenticatedMcpServer(
  notesKv: KVNamespace,
  db: D1Database,
  caller: CallerIdentity,
  onNotesChanged: () => void,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List My Account Notes",
      description:
        "List your own saved Stockroom account notes within the signed-in company workspace. Supports optional category or account filters and returns IDs, accounts, categories, titles, and timestamps (use get_note for full body text).",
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
        title: "List My Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, account, limit, cursor }) => {
      const { notes, nextCursor } = await listUserNotesFromKv(notesKv, caller, {
        category,
        account,
        limit,
        cursor,
      });

      const summaryText =
        notes.length === 0
          ? `No notes found for ${caller.email} in ${caller.orgName}. Use create_note to save one.`
          : `Found ${notes.length} note(s) in ${caller.orgName}:\n${notes
              .map((n) => `- [${n.id}] (${n.category}) ${n.account}: ${n.title}`)
              .join("\n")}`;

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          notes,
          totalReturned: notes.length,
          nextCursor,
        },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get My Account Note",
      description:
        "Retrieve one of your own Stockroom account notes by its ID. Does not access other users' notes or search by title (use list_notes first to find your note IDs).",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .regex(
            NOTE_ID_REGEX,
            "Note ID must be 4-64 alphanumeric, underscore, or hyphen characters.",
          )
          .describe("The exact note ID returned by list_notes or create_note."),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        title: "Get My Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await notesKv.get<Note>(
        userNoteKey(caller.orgId, caller.userId, id),
        "json",
      );
      if (!note) {
        return toolError(
          `Note "${id}" was not found for your account. Call list_notes to see your note IDs.`,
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
        "Create and persist a personal Stockroom customer account note scoped to your signed-in user and company in Workers KV.",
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

      await notesKv.put(
        userNoteKey(caller.orgId, caller.userId, note.id),
        JSON.stringify(note),
        { metadata },
      );
      onNotesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note ${note.id} (${noteUri(note.id)}) in ${caller.orgName} for ${note.account}: "${note.title}".`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete My Account Note",
      description:
        "Permanently delete one of your own Stockroom account notes by its ID. Call list_notes first if you do not have the exact note ID.",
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
        title: "Delete My Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const key = userNoteKey(caller.orgId, caller.userId, id);
      const existing = await notesKv.get<Note>(key, "json");
      if (!existing) {
        return toolError(
          `Cannot delete: note "${id}" was not found for your account. Call list_notes to verify your note IDs.`,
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

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List all staff members and their roles in your signed-in company. Admin-only: returns a 403-style authorization error if your current company role is 'member'.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        members: z.array(CompanyMemberSchema),
      }),
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin" && caller.role !== "owner") {
        return toolError(
          `403 Forbidden: Only company admins can list company members. Your current role in "${caller.orgName}" is "${caller.role}".`,
        );
      }

      const members = await listCompanyMembers(db, caller.orgId);

      return {
        content: [
          {
            type: "text",
            text: `Members of ${caller.orgName} (${members.length}):\n${members
              .map((m) => `- ${m.name} <${m.email}> (${m.role})`)
              .join("\n")}`,
          },
        ],
        structuredContent: {
          companyId: caller.orgId,
          companyName: caller.orgName,
          members,
        },
      };
    },
  );

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const { notes } = await listUserNotesFromKv(notesKv, caller, { limit: 100 });
      return {
        resources: notes.map((note) => ({
          uri: noteUri(note.id),
          name: `${note.account} — ${note.title}`,
          title: note.title,
          description: `[${note.category}] Note for ${note.account} (created ${note.createdAt})`,
          mimeType: "text/plain",
        })),
      };
    },
    complete: {
      id: async (value) => {
        const { notes } = await listUserNotesFromKv(notesKv, caller, { limit: 100 });
        return notes.map((n) => n.id).filter((id) => id.startsWith(value));
      },
    },
  });

  server.registerResource(
    "account-note",
    noteTemplate,
    {
      title: "Stockroom Account Note",
      description: "Read one of your saved Stockroom account notes by ID.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!rawId || !NOTE_ID_REGEX.test(rawId)) {
        throw new ResourceNotFoundError(uri.href, `Invalid note URI: ${uri.href}`);
      }

      const note = await notesKv.get<Note>(
        userNoteKey(caller.orgId, caller.userId, rawId),
        "json",
      );
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note "${rawId}" was not found for your account.`,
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

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize My Account Notes",
      description:
        "Prepare a concise manager summary of your Stockroom account notes, optionally filtered by a tag (category or account).",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional category or account tag to focus on."),
      }),
    },
    ({ tag }) => {
      const filterLine = tag
        ? `Focus on notes matching the tag or category "${tag}".`
        : "Include all of your recent account notes.";

      return {
        description: `Summarize ${caller.orgName} account notes for ${caller.name}.`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Prepare a clear summary of my Stockroom account notes in ${caller.orgName}.`,
                filterLine,
                "First check any note://{id} resources already attached in context; then call list_notes (and get_note for full bodies) so nothing is missed.",
                "Group the summary by customer account and highlight open follow-ups with note IDs.",
              ].join("\n\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}
