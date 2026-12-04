Live MCP URL: https://learn-mcp-step-03.mcp-step01.workers.dev/mcp

# Step 03 Notes: `learn-mcp-step-03`

## What Was Built

- **Tools (`src/index.ts`):** Kept `list_notes`, `get_note`, `create_note`, and `delete_note` backed by Workers KV (`NOTES` binding, KV namespace ID `bbcd50b0d05942a79ca9c15e0a388f52`).
- **Resources (`note://{id}`):** Registered a `ResourceTemplate` (`account-note`) that enumerates every saved note in `resources/list`, returns formatted note text from `resources/read`, supports URI ID autocompletion, and throws `ResourceNotFoundError` for unknown IDs.
- **List-Changed Notifications:** `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`.
- **Prompt (`summarize_notes`):** Accepts an optional `tag` string argument and returns user-role instructions telling the model to inspect attached `note://{id}` resources and call `list_notes` / `get_note`.

## Why `resourcesChanged()` Only Reaches Open Streams on the Same Handler

`createMcpHandler` maintains an in-process `ServerEventBus` inside that single Worker isolate. When `mcpHandler.notify.resourcesChanged()` runs, it publishes `notifications/resources/list_changed` only to clients that currently hold an open `subscriptions/listen` SSE stream connected to **that exact handler instance**. Other Worker isolates (or clients that only issue stateless `POST /mcp` requests without keeping a listen stream open) do not receive the push notification and instead see the updated list on their next `resources/list` call. For a learning notes server at Step 03, that trade-off is fine—real cross-instance fan-out comes later with Durable Objects and Events (Steps 11 and 15).

## Why MCP Prompts Are Rarely Used Today (vs. Skills over MCP in Step 10)

Prompts remain in the `2026-07-28` spec, but most production servers avoid relying on them heavily:

- **Who picks it:** **Prompts** are user-controlled (the person must know a slash command or menu item exists and manually select it). **Skills over MCP** (`skill://` resources in Step 10) are discovered and loaded by the **model** whenever user intent matches.
- **When it loads:** A **prompt** injects canned text only at the moment a user explicitly invokes it. A **skill** travels with the server and loads progressively on demand mid-conversation.
- **Cross-client consistency:** Client UI support for prompts (and even resource pickers) varies widely across Claude, ChatGPT, and other hosts, whereas Skills over MCP and tools work reliably as part of the model's reasoning loop.

## Primitive-by-Primitive Review: Tool, Resource, or Prompt?

| Feature | Current Primitive | Why It Fits (or What Should Move) |
| --- | --- | --- |
| `create_note`, `delete_note` | **Tool** | Mutating actions with side effects and validated parameters must be tools (and `delete_note` stays `destructiveHint: true`). |
| `list_notes` | **Tool** (plus `resources/list`) | Keep as a tool so the model can filter by `category` / `account` and paginate on demand. |
| `get_note` vs. `note://{id}` | **Tool + Resource** | `note://{id}` is ideal when the **user or host** wants to attach a specific note directly into chat context; keeping `get_note` ensures the **model** can still fetch notes in clients that don't expose a resource attachment UI yet. |
| `summarize_notes` | **Prompt** | Works as a simple user-triggered template here, and in Step 10 this kind of reusable workflow moves to a **Skill over MCP** (`skill://`) so the model can apply the summarization procedure automatically without requiring the user to trigger a slash command. |

## Run, Typecheck, Test, and Deploy

Run commands from `step-03-resources-and-prompts/`:

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
npm run dev
npm run deploy
```

## Testing in Claude, ChatGPT, and MCP Inspector

1. **MCP Inspector (best for inspecting all 3 primitives directly):**
   ```powershell
   npx @modelcontextprotocol/inspector
   ```
   Connect via **Streamable HTTP** to `https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp` (or `http://localhost:8787/mcp` locally):
   - Under **Tools**, run `create_note` to add a note.
   - Under **Resources**, click **List Resources** / **List Templates** (`note://{id}`), then click a `note://note_...` item to read its contents.
   - Under **Prompts**, list `summarize_notes`, optionally pass `tag: "pricing"`, and click **Get Prompt**.
2. **Claude (`claude.ai` / Claude Desktop):** Add the live `/mcp` URL in **Settings → Connectors**, then attach a `note://...` resource or pick the `summarize_notes` prompt from the connector menu (if a resource/prompt isn't shown in the UI yet, verify it in MCP Inspector and note that in `NOTES.md`).
3. **ChatGPT:** Connect the live `/mcp` URL as a custom MCP server and record how ChatGPT surfaces resources and prompts today alongside your tool test.
