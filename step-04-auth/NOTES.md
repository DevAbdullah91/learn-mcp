Live MCP URL: https://learn-mcp-step-04.mcp-step01.workers.dev/mcp

# Step 04 Notes: `learn-mcp-step-04`

## What Was Built

- **OAuth 2.1 + MCP Authorization (`src/auth.ts`, `src/index.ts`):**
  - Better Auth (`1.7.29`) backed by **Cloudflare D1** (`learn-mcp-step-04-auth`, ID `b4ae0727-c1c5-44db-bad8-fd82ddf893c9`, migrated via `migrations/0001_init.sql`).
  - `jwt({ disableSettingJwtHeader: true })` + `disabledPaths: ["/token"]` for JWKS/JWT access tokens without conflicting with `/oauth2/token`.
  - `organization({ creatorRole: "admin" })` + `databaseHooks`: every user gets a personal company with `"admin"` role on first sign-up, and new sessions set `activeOrganizationId`.
  - `mcp({ loginPage: "/sign-in", consentPage: "/consent", resource: "<origin>/mcp", postLogin: ... })`: issues audience-bound JWT access tokens (`aud = <origin>/mcp`), serves RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`), prompts multi-company users at `/select-organization`, and binds consent + the `https://stockroom.example/org_id` token claim to the chosen company.
  - `cimd({ metadataProfile: "mcp-2026-07-28" })` with a Worker-safe `fetchClientMetadataResource` (HTTPS only, GET/HEAD only, rejects private IP literals, never follows redirects), while keeping `allowDynamicClientRegistration: true` and `allowUnauthenticatedClientRegistration: true` as the DCR fallback allowed by the spec.
- **Per-Request Membership & Role Verification:**
  - `requireMcpAuth` validates the Bearer token (`iss`, `aud`, `exp`, JWKS signature) and returns `401` with `WWW-Authenticate` when missing/invalid.
  - Before invoking `createMcpHandler`, `/mcp` re-queries D1's `member` table for `(userId, orgId)` on **every request**, so removing or demoting a user takes effect immediately on their next call.
- **Per-User Scoped Notes & Role-Checked Tool (`src/mcp-server.ts`):**
  - KV notes use key prefix `org:<orgId>:user:<userId>:note:<noteId>` (with `orgId` and `userId` taken solely from the verified caller identity, never from tool arguments).
  - Added admin-only `list_company_members` tool that returns a clear `403 Forbidden` tool error when called by a `"member"`.

## Client Registration: CIMD vs. DCR

- **2026-07-28 spec preference:** **Client ID Metadata Documents (CIMD)** (`client_id_metadata_document_supported: true`), where a client passes an HTTPS URL as `client_id` and the server fetches its metadata document without storing a separate client record per user connection.
- **DCR fallback:** **Dynamic Client Registration** (`/api/auth/oauth2/register`) remains enabled so clients that still use DCR (such as **Claude** connectors and **ChatGPT** / older **MCP Inspector** builds depending on client version) can register automatically when connecting.

## Security Review Notes

- **Token audience & issuer:** `requireMcpAuth` enforces `aud === "<origin>/mcp"` and `iss === "<origin>/api/auth"`, rejecting tokens minted for any other resource.
- **Role freshness:** Roles are never trusted from cached claims; D1 `member` is queried on every `/mcp` call.
- **Secrets:** `BETTER_AUTH_SECRET` (32+ bytes) lives only in `.dev.vars` locally (gitignored) and Cloudflare Worker secrets (`npx wrangler secret put BETTER_AUTH_SECRET`) in production.
- **CORS & Redirects:** Discovery (`/.well-known/*`) and `401`/`403` responses expose `WWW-Authenticate` for browser clients; OAuth redirect URIs are strictly matched by Better Auth against registered/CIMD `redirect_uris`.

## Run, Typecheck, Test, and Deploy

From `step-04-auth/`:

```powershell
# 1. Local dev secret (never commit .dev.vars)
Copy-Item .dev.vars.example .dev.vars
# Edit .dev.vars and set BETTER_AUTH_SECRET to a 32+ char random string

# 2. Typecheck and run tests (includes full OAuth PKCE + isolation + role tests)
npm run typecheck
npm test

# 3. Set production secret and deploy
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Connecting & Signing In (Claude, ChatGPT, MCP Inspector)

1. Deploy and update line 1 of this `NOTES.md` with `https://learn-mcp-step-04.<your-subdomain>.workers.dev/mcp`.
2. **Claude (`claude.ai` / Claude Desktop):** **Settings → Connectors → Add custom connector** → paste the `/mcp` URL (leave Client ID/Secret blank so OAuth auto-discovers). Click **Connect** → a browser window opens `/sign-in` → switch to **Create account**, sign up with email/password, approve `/consent` → test creating/listing notes and calling `list_company_members`.
3. **ChatGPT:** Add the `/mcp` URL as a custom MCP server in **ChatGPT Plugins** → complete the browser sign-in & consent flow → verify notes and `list_company_members`.
4. **MCP Inspector:** Run `npx @modelcontextprotocol/inspector`, select **Streamable HTTP**, paste the `/mcp` URL, and click **Connect** (Inspector runs the OAuth PKCE popup automatically).
5. Save screenshots as `step-04-auth/claude.png` and `step-04-auth/chatgpt.png`.
