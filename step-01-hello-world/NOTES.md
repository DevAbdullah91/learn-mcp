Live MCP URL: https://learn-mcp-step-01.mcp-step01.workers.dev/mcp

# Step 01 Notes: `learn-mcp-step-01`

## What Was Built

- **Stateless Remote MCP Server** (`src/index.ts`) using `createMcpHandler` from `agents/mcp/server` and `McpServer` from `@modelcontextprotocol/server` (MCP SDK v2) over Streamable HTTP at `/mcp`.
- **Two tools:**
  - `greet` — takes a required `name` string and returns a greeting.
  - `get_time` — takes an optional IANA `timezone` (defaults to `UTC`) and returns formatted + ISO timestamps, or a recoverable MCP error (`isError: true`) for invalid timezones.

## Why `McpServer` Is Created Inside the Factory (Not at Module Scope)

`createMcpHandler` is created once at module startup, while `createMcpServer()` runs on every incoming request to build a fresh `McpServer` + tool registrations.

If `McpServer` were created once at module level and reused across concurrent requests:
1. **Transport collision:** `McpServer` binds to one request's transport at a time (`product.connect(transport)`). Concurrent requests would fail `assertNotServing` ("The factory returned an instance that is still serving another request") or overwrite each other's active transport.
2. **Cross-request state leak:** Any per-request context, auth props, or response stream callbacks attached to the server instance could bleed from one caller's request into another.

## Run, Typecheck, Test, and Deploy

Run commands from `step-01-hello-world/`:

```bash
# Install dependencies (use --legacy-peer-deps on npm v10 if arborist hits the edgesOut peer bug)
npm install --legacy-peer-deps

# Generate Cloudflare Env types and run TypeScript 7 typechecking
npm run typecheck

# Run Vitest suite in the Workers runtime (includes 20-request concurrency test)
npm test

# Start the local Worker at http://localhost:8787/mcp
npm run dev

# In a second terminal, inspect tools interactively with MCP Inspector
npx @modelcontextprotocol/inspector
# Select "Streamable HTTP", enter http://localhost:8787/mcp, and click Connect

# Log in to Cloudflare (first time) and deploy
npx wrangler login
npm run deploy
```
