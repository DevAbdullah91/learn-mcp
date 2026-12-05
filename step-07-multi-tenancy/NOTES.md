https://learn-mcp-step-07.mcp-step01.workers.dev/mcp

# Step 07 verification notes

- Local typecheck: passed after the tenant helper and member removal input fixes.
- Automated tests: `npm test` passed after those fixes (19 tests across four files). A focused rerun of the tenant isolation test passed after adding a guessed order ID probe.
- Live OAuth discovery: HTTP 200. The unauthenticated `/mcp` endpoint returns HTTP 401 with a Bearer challenge, as expected.
- Claude: the connector display name says "Mcp-step08 MCP", but `claude-connector-url.png` confirms it points to the Step 07 Worker. `claude-companies.png` and `claude-settings.png` show one admin's active company and settings update.
- ChatGPT: `chatgpt-companies.png` and `chatgpt-settings.png` show one admin's active company and settings. The currency update/readback used PKR when the setting was already PKR, so it does not show a before-and-after value change.
- In both clients, a member refusal and a second company's data remain untested. The final `claude.png` / `chatgpt.png` submission screenshots remain pending.
- The source now removes a member by email so no tool accepts a company or user ID as input. The deployed Worker will need a new deployment before this change is live.

## Practice

Answer key from README.md (reference, not a timed attempt): 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C.

## Reflection

What I learned: A Step 07 MCP connection belongs to one active company, and tenant checks, row-level security, and company-scoped cache keys help keep its data separate.
What was hard and how I got past it: Connecting the deployed server was difficult because the Worker needed its auth secret and the connector needed the /mcp URL. I corrected those settings and checked the company tools in Claude.
What I will learn next on my own: I will test member permissions and data isolation with two real users in different companies.
