# Good vs. Bad MCP Tool Design

This step compares the production notes tools in [src/index.ts](src/index.ts) against the deliberately flawed `do_note` tool in [src/bad-tool-example.ts](src/bad-tool-example.ts).

| Dimension | Bad (`do_note`) | Good (`list_notes`, `get_note`, `create_note`, `delete_note`) | Why the Good Version Gets Called Correctly |
| --- | --- | --- | --- |
| **Granularity & naming** | One overloaded `do_note` tool handles adds, deletes, and reads. | Separate verb-noun tools (`list_notes`, `get_note`, `create_note`, `delete_note`). | Models route intent cleanly when each action has its own tool, and hosts require read/write separation so safe reads aren't treated like mutations. |
| **Description** | No `description` at all. | Explicit contract stating what the tool does, what it returns, and what *other* tool to call instead. | The model never sees source code—the description is the prompt it uses to pick the right tool. |
| **Input schema** | Optional `action: string`, `data: z.any()`, no `.describe()` hints or length bounds. | Required fields, `z.enum(["call", "meeting", "follow_up", "pricing", "general"])`, regex ID check, max lengths, and `.describe()` on every field. | Tight schemas prevent the model from guessing field names (`"add"` vs `"create"`) or sending invalid shapes. |
| **Annotations** | None (host assumes worst-case side effects). | `readOnlyHint: true` on `list_notes` and `get_note`; `destructiveHint: true` on `delete_note`. | Hosts (Claude / ChatGPT) can auto-approve reads and prompt the user before destructive deletes. |
| **Output shape** | Bare `"ok"` text with no created ID and no `outputSchema`. | Concise human summary **plus** typed `structuredContent` matching `outputSchema`, including the new note ID. | The model gets the ID it needs for follow-up `get_note` or `delete_note` calls, and clients/widgets can parse structured fields reliably. |
| **Error handling** | Throws opaque `new Error("Bad request")`. | Returns `{ isError: true, content: [...] }` telling the model what failed and what to call next (`list_notes`). | Recoverable errors let the model self-correct instead of giving up or retrying the same bad call. |
| **State storage** | Module-level `Map` in Worker memory. | Cloudflare Workers KV (`env.NOTES`). | Cloudflare runs multiple Worker isolates; module memory drops or diverges between requests, while KV is shared across every copy. |
