Live MCP URL: https://learn-mcp-step-02.mcp-step01.workers.dev/mcp

# Step 02 Notes: `learn-mcp-step-02`

## What Was Built

- **Account Notes Toolset (`src/index.ts`)** stored in Cloudflare **Workers KV** (`NOTES` binding, KV namespace ID `e347041b9c7b451085a8edcdcc282e42`):
  - `list_notes` — read-only, paginated listing with optional `category` and `account` filters using KV metadata.
  - `get_note` — read-only lookup of a full note by ID, returning a recoverable `isError: true` hint if missing.
  - `create_note` — validates `account`, `category`, `title`, and `content`, persists to KV, and returns the generated note ID + `structuredContent`.
  - `delete_note` — checks existence first, deletes from KV, and is annotated `destructiveHint: true`.
- **Bad-vs-Good Comparison:** [src/bad-tool-example.ts](src/bad-tool-example.ts) and [COMPARISON.md](COMPARISON.md).

## Why Module-Level Memory Fails vs. Workers KV

Cloudflare Workers may serve consecutive MCP requests from different isolates or edge regions. Any note stored in a module-level `Map` or array vanishes on isolate eviction and is invisible to other copies of the Worker. Storing notes in Workers KV (`env.NOTES`) persists them outside the isolate so every Worker instance reads the same data (note: KV is eventually consistent across regions, which is acceptable for demo notes before moving to Neon Postgres in Step 5).

## How Claude and ChatGPT Use Tool Annotations

- `readOnlyHint: true` (`list_notes`, `get_note`): signals no side effects, so hosts can auto-approve read calls smoothly without interrupting the user.
- `destructiveHint: true` (`delete_note`): signals irreversible deletion, so hosts surface a confirmation prompt to the user before executing.

## Run, Typecheck, Test, and Deploy

Run commands from `step-02-tool-design/`:

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
npm run dev
npm run deploy
```

## Five Realistic Prompts to Test Tool Selection

Try these in order in **Claude** and **ChatGPT** after connecting `https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp`:

1. **Create (`create_note`):**
   > Log a pricing note for Karachi Foods: "Send Q4 wholesale price list" — Called Ali today; he wants the updated wholesale price list by Friday.
2. **Create a second note (`create_note`):**
   > Save a call note for Lahore Grocers titled "Initial discovery call" saying we discussed Stockroom's back-office sync.
3. **Filter & list (`list_notes`):**
   > Show me all pricing notes we have for Karachi Foods.
4. **Read full details (`get_note`):**
   > Open the full details of that Karachi Foods note so I can see what Ali asked for.
5. **Delete with confirmation (`delete_note`) + error recovery:**
   > Delete the Lahore Grocers note, and then try fetching that same note ID again to verify it's gone.
