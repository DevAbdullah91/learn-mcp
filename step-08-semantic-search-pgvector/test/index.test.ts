import { applyD1Migrations, SELF, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth";
import { forTenant, withPgClient } from "../src/db";
import { seedOrgFromDemo } from "../src/seed-org";
// Vite inlines the tool source at transform time â€” node:fs is not reliable
// inside the Workers runtime where these tests execute.
import mcpServerSource from "../src/mcp-server.ts?raw";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

function buildSignedOAuthQuery(search: string): string {
  const params = new URLSearchParams(search);
  const names = params.getAll("ba_param");
  const allowed = new Set(names);
  const signed = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      signed.append(key, value);
    }
  }
  return signed.toString();
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = toBase64Url(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = toBase64Url(new Uint8Array(digest));
  return { verifier, challenge };
}

function mergeCookies(existing: string, setCookieHeaders: string[]): string {
  const jar = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const header of setCookieHeaders) {
    const pair = header.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function getSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") {
    return anyHeaders.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

async function registerTestClient(): Promise<string> {
  const res = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Vitest Step 08 Client",
      redirect_uris: ["http://localhost/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email mcp:tools",
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

async function signUpUser(email: string, name: string, password: string): Promise<{ userId: string; cookie: string }> {
  const res = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost",
    },
    body: JSON.stringify({ email, name, password }),
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as { user: { id: string } };
  return { userId: data.user.id, cookie: mergeCookies("", getSetCookies(res.headers)) };
}

async function mintOAuthAccessToken(clientId: string, cookie: string, organizationId?: string): Promise<string> {
  const { verifier, challenge } = await createPkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", "http://localhost/callback");
  authorizeUrl.searchParams.set("scope", "openid profile email mcp:tools");
  authorizeUrl.searchParams.set("state", "test-state");
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const nextRes = await SELF.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: { Cookie: cookie },
    redirect: "manual",
  });
  expect(nextRes.status).toBe(302);
  cookie = mergeCookies(cookie, getSetCookies(nextRes.headers));

  let location = new URL(nextRes.headers.get("location")!, "http://localhost");
  if (location.pathname === "/select-organization") {
    expect(organizationId).toBeTruthy();
    const selected = await SELF.fetch("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie: cookie },
      body: JSON.stringify({ organizationId }),
    });
    expect(selected.status).toBe(200);
    cookie = mergeCookies(cookie, getSetCookies(selected.headers));
    const continued = await SELF.fetch("http://localhost/api/auth/oauth2/continue", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie: cookie },
      body: JSON.stringify({ postLogin: true, oauth_query: buildSignedOAuthQuery(location.search) }),
    });
    expect(continued.status).toBe(200);
    location = new URL(((await continued.json()) as { url: string }).url, "http://localhost");
  }
  expect(location.pathname).toBe("/consent");
  const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost",
      Cookie: cookie,
    },
    body: JSON.stringify({ accept: true, oauth_query: buildSignedOAuthQuery(location.search) }),
  });
  expect(consentRes.status).toBe(200);
  const consentBody = (await consentRes.json()) as { url: string };
  const code = new URL(consentBody.url).searchParams.get("code")!;

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: "http://localhost/callback",
    client_id: clientId,
    code_verifier: verifier,
    resource: "http://localhost/mcp",
  });

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams.toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

async function postAuthedMcp(
  token: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: JsonRpcResponse }> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || contentType.includes("application/json")) {
    return {
      status: response.status,
      body: (await response.json()) as JsonRpcResponse,
    };
  }

  const bodyText = await response.text();
  const dataLines = bodyText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0 && line !== "[DONE]");
  return { status: 200, body: JSON.parse(dataLines.at(-1)!) as JsonRpcResponse };
}

describe("learn-mcp-step-08 Neon Postgres, 3NF schema, and read-only tools", () => {
  let seededOrgId: string | null = null;
  // Orgs seeded by other test cases, cleaned up the same way as seededOrgId.
  const extraSeededOrgIds: string[] = [];

  async function cleanOrgRows(orgId: string): Promise<void> {
    const appEnv = env as unknown as AppEnv;
    // forTenant sets app.tenant_id so cleanup still works once FORCE ROW LEVEL
    // SECURITY is applied (with no company set, the policies hide every row).
    await forTenant(appEnv.DATABASE_URL, orgId, async (client) => {
      await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    });
  }

  beforeAll(async () => {
    const testEnv = env as unknown as AppEnv & { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  afterAll(async () => {
    for (const orgId of extraSeededOrgIds) {
      await cleanOrgRows(orgId);
    }
    if (!seededOrgId) return;
    await cleanOrgRows(seededOrgId);
  }, 30_000);

  it("rejects unauthenticated /mcp with 401", async () => {
    const res = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("creates the connector role without BYPASSRLS", async () => {
    const appEnv = env as unknown as AppEnv;
    // Read as the owner (migrations run as the owner). If this role ever gets
    // BYPASSRLS â€” for example by being created in the Neon console, which
    // joins neon_superuser â€” it would skip every row-level security policy.
    const rows = await withPgClient(appEnv.DATABASE_URL, async (client) => {
      const res = await client.query<{ rolbypassrls: boolean; rolcreaterole: boolean }>(
        "SELECT rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app';",
      );
      return res.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.rolbypassrls).toBe(false);
    expect(rows[0]!.rolcreaterole).toBe(false);
  });

  it(
    "exposes schema, answers business questions per tenant, and surfaces flat-table anomalies",
    async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const alice = await signUpUser("alice-step08@stockroom.test", "Alice", "Password123!");
    const bob = await signUpUser("bob-step08@stockroom.test", "Bob", "Password123!");

    const aliceOrg = await appEnv.DB
      .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
      .bind(alice.userId)
      .first<{ organizationId: string }>();
    seededOrgId = aliceOrg!.organizationId;

    // Seed sample data into Alice's company only (Bob's company stays empty).
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await seedOrgFromDemo(client, seededOrgId!);
    });

    const aliceToken = await mintOAuthAccessToken(clientId, alice.cookie);
    const bobToken = await mintOAuthAccessToken(clientId, bob.cookie);

    // 1. All read-only sales tools are registered with readOnlyHint: true
    const toolsRes = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const tools = toolsRes.body.result?.tools ?? [];
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const found = tools.find((t) => t.name === name);
      expect(found).toBeDefined();
      expect(found?.annotations?.readOnlyHint).toBe(true);
    }

    // 2. describe_schema returns public 3NF tables and staging.flat_sales
    const schemaRes = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "describe_schema", arguments: {} },
    });
    const tables = schemaRes.body.result?.structuredContent?.tables as Array<{
      schema: string;
      table: string;
      primaryKey: string[];
    }>;
    expect(tables.some((t) => t.schema === "public" && t.table === "customers" && t.primaryKey.includes("org_id"))).toBe(true);
    expect(tables.some((t) => t.schema === "public" && t.table === "order_items")).toBe(true);
    expect(tables.some((t) => t.schema === "staging" && t.table === "flat_sales")).toBe(true);

    // 3. answer_business_question returns real Neon data for Alice and 0 rows for Bob
    const aliceRev = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
    });
    expect(aliceRev.body.result?.structuredContent?.rowCount).toBe(12);

    const bobRev = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
    });
    expect(bobRev.body.result?.structuredContent?.rowCount).toBe(0);

    // 4. compare_designs catches the Karachi vs Karachi South update anomaly & 1NF revenue diff
    const cityCompare = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "compare_designs", arguments: { comparison: "customer_cities" } },
    });
    const flatCities = cityCompare.body.result?.structuredContent?.flatResults as Array<{
      customer_id: string;
      customer_city: string;
    }>;
    const normCities = cityCompare.body.result?.structuredContent?.normalizedResults as Array<{
      customer_id: string;
      customer_city: string;
    }>;
    expect(flatCities.filter((r) => r.customer_id === "CUST-01")).toHaveLength(2);
    expect(normCities.filter((r) => r.customer_id === "CUST-01")).toHaveLength(1);

    const revCompare = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "compare_designs", arguments: { comparison: "revenue_totals" } },
    });
    const flatTotal = (revCompare.body.result?.structuredContent?.flatResults as Array<{ flat_revenue: number }>)[0]!.flat_revenue;
    const normTotal = (revCompare.body.result?.structuredContent?.normalizedResults as Array<{ normalized_revenue: number }>)[0]!.normalized_revenue;
    expect(normTotal).toBeGreaterThan(flatTotal);
  },
  60_000,
);

it(
  "pages orders, summarizes sales, and creates an order transactionally",
  async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const carol = await signUpUser("carol-step08@stockroom.test", "Carol", "Password123!");
    const carolOrg = await appEnv.DB
      .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
      .bind(carol.userId)
      .first<{ organizationId: string }>();
    const carolOrgId = carolOrg!.organizationId;
    extraSeededOrgIds.push(carolOrgId);

    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await seedOrgFromDemo(client, carolOrgId);
    });

    const token = await mintOAuthAccessToken(clientId, carol.cookie);

    // 1. Tool registrations and annotations
    const toolsRes = await postAuthedMcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = toolsRes.body.result?.tools ?? [];
    expect(tools.find((t) => t.name === "list_orders")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
    const createMeta = tools.find((t) => t.name === "create_order");
    expect(createMeta?.annotations?.readOnlyHint).toBe(false);
    expect(createMeta?.annotations?.destructiveHint).toBe(false);

    // 2. Cursor pagination: page 1 has a cursor, page 2 does not repeat rows
    const page1 = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5 } },
    });
    const p1 = page1.body.result?.structuredContent as {
      orders: Array<{ order_id: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(p1.orders).toHaveLength(5);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    const page2 = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5, cursor: p1.nextCursor } },
    });
    const p2 = page2.body.result?.structuredContent as { orders: Array<{ order_id: string }> };
    const page1Ids = new Set(p1.orders.map((o) => o.order_id));
    expect(p2.orders.some((o) => page1Ids.has(o.order_id))).toBe(false);

    // 3. Filters: only CUST-01's orders come back
    const filtered = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "list_orders", arguments: { customerId: "CUST-01", limit: 100 } },
    });
    const f = filtered.body.result?.structuredContent as { orders: Array<{ customer_id: string }> };
    expect(f.orders.length).toBeGreaterThan(0);
    expect(f.orders.every((o) => o.customer_id === "CUST-01")).toBe(true);

    // 4. Summaries by month and by product
    const monthRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "get_sales_summary", arguments: { groupBy: "month" } },
    });
    const month = monthRes.body.result?.structuredContent as { rowCount: number; totalRevenue: number };
    expect(month.rowCount).toBe(12);
    expect(month.totalRevenue).toBeGreaterThan(0);

    const prodRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "get_sales_summary", arguments: { groupBy: "product" } },
    });
    expect((prodRes.body.result?.structuredContent as { rowCount: number }).rowCount).toBeGreaterThan(0);

    // 5. create_order happy path: header + line written, catalog price copied
    const beforeRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "list_orders", arguments: { customerId: "CUST-02", limit: 100 } },
    });
    const beforeCount = (beforeRes.body.result?.structuredContent as { orders: unknown[] }).orders.length;

    const createRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 8, method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "CUST-02", items: [{ productId: "PROD-01", quantity: 3 }] },
      },
    });
    expect(createRes.body.result?.isError ?? false).toBe(false);
    const created = createRes.body.result?.structuredContent as {
      orderId: string;
      total: number;
      lines: Array<{ quantity: number; unitPrice: number }>;
    };
    expect(created.orderId).toMatch(/^ORD-/);
    expect(created.lines).toHaveLength(1);
    expect(created.lines[0]!.quantity).toBe(3);
    expect(created.lines[0]!.unitPrice).toBe(45);
    expect(created.total).toBe(135);

    const afterRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "list_orders", arguments: { customerId: "CUST-02", limit: 100 } },
    });
    const afterOrders = (afterRes.body.result?.structuredContent as { orders: Array<{ order_id: string }> }).orders;
    expect(afterOrders).toHaveLength(beforeCount + 1);
    expect(afterOrders.some((o) => o.order_id === created.orderId)).toBe(true);

    // 6. Unknown customer: a clear, recoverable error â€” the same message whether
    // the row is missing or belongs to another company (org_id is in the WHERE)
    const badCustomer = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "CUST-NOPE", items: [{ productId: "PROD-01", quantity: 1 }] },
      },
    });
    expect(badCustomer.body.result?.isError).toBe(true);
    expect((badCustomer.body.result?.content as Array<{ text: string }>)[0]!.text).toContain(
      'Customer "CUST-NOPE" was not found in your company',
    );

    // 7. Duplicate product line: rejected before any row is written
    const dup = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerId: "CUST-02",
          items: [
            { productId: "PROD-01", quantity: 1 },
            { productId: "PROD-01", quantity: 2 },
          ],
        },
      },
    });
    expect(dup.body.result?.isError).toBe(true);
    expect((dup.body.result?.content as Array<{ text: string }>)[0]!.text).toContain("appears more than once");

    // Both failed attempts wrote nothing: still exactly one new order
    const finalRes = await postAuthedMcp(token, {
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "list_orders", arguments: { customerId: "CUST-02", limit: 100 } },
    });
    const finalOrders = (finalRes.body.result?.structuredContent as { orders: Array<{ order_id: string }> }).orders;
    expect(finalOrders).toHaveLength(beforeCount + 1);
  },
  60_000,
);

it(
  "data matrix: a company sees only its own rows in every table and tool, and the three planted bugs are caught by the right check",
  async () => {
    const appEnv = env as unknown as AppEnv;
    const connectorUrl = appEnv.CONNECTOR_DATABASE_URL;

    // --- Setup: two companies with data, plus rows only Eve's company has ---
    const clientId = await registerTestClient();
    const dave = await signUpUser("dave-step08@stockroom.test", "Dave", "Password123!");
    const eve = await signUpUser("eve-step08@stockroom.test", "Eve", "Password123!");
    const daveOrg = (
      await appEnv.DB
        .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
        .bind(dave.userId)
        .first<{ organizationId: string }>()
    )!.organizationId;
    const eveOrg = (
      await appEnv.DB
        .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
        .bind(eve.userId)
        .first<{ organizationId: string }>()
    )!.organizationId;
    extraSeededOrgIds.push(daveOrg, eveOrg);

    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await seedOrgFromDemo(client, daveOrg);
      await seedOrgFromDemo(client, eveOrg);
      // Rows only Eve's company has, written as the owner (setup only):
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'EVE-ONLY-CUST', 'Eve Only Customer', 'eve-only@stockroom.test', 'Karachi')
         ON CONFLICT (org_id, customer_id) DO NOTHING;`,
        [eveOrg],
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, 'EVE-MARKER', 'CUST-01', '2026-06-15')
         ON CONFLICT (org_id, order_id) DO NOTHING;`,
        [eveOrg],
      );
    });

    const daveToken = await mintOAuthAccessToken(clientId, dave.cookie);

    // --- 1. Every table, probed as Dave through the connector role ---
    // DISTINCT org_id must be only Dave's: if any row of another company were
    // visible, the matrix would fail here.
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      const orgs = await forTenant(connectorUrl, daveOrg, async (client) => {
        const res = await client.query<{ org_id: string }>(
          `SELECT DISTINCT org_id FROM public.${table};`,
        );
        return res.rows.map((r) => r.org_id);
      });
      expect(orgs, `table ${table} leaked another company's rows`).toEqual([daveOrg]);
    }

    // The owner (who bypasses RLS) proves Eve's marker really exists â€” Dave's
    // probe above could have seen it if isolation were broken.
    const ownerCounts = await withPgClient(appEnv.DATABASE_URL, async (client) => {
      const eveMarker = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM public.orders WHERE org_id = $1 AND order_id = 'EVE-MARKER';",
        [eveOrg],
      );
      const daveOrders = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM public.orders WHERE org_id = $1;",
        [daveOrg],
      );
      return { eveMarker: Number(eveMarker.rows[0]!.n), daveOrders: Number(daveOrders.rows[0]!.n) };
    });
    expect(ownerCounts.eveMarker).toBe(1);
    expect(ownerCounts.daveOrders).toBe(16);

    // Dave's own probe for Eve's marker: invisible.
    const daveSeesMarker = await forTenant(connectorUrl, daveOrg, async (client) => {
      const res = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM public.orders WHERE org_id = $1 AND order_id = 'EVE-MARKER';",
        [daveOrg],
      );
      return Number(res.rows[0]!.n);
    });
    expect(daveSeesMarker).toBe(0);

    // --- 2. Every tool, called as Dave ---
    const listRes = await postAuthedMcp(daveToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 100 } },
    });
    const listed = listRes.body.result?.structuredContent as {
      orders: Array<{ order_id: string }>;
    };
    expect(listed.orders).toHaveLength(16);
    expect(listed.orders.some((o) => o.order_id === "EVE-MARKER")).toBe(false);

    const summaryRes = await postAuthedMcp(daveToken, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "get_sales_summary", arguments: { groupBy: "month" } },
    });
    expect((summaryRes.body.result?.structuredContent as { rowCount: number }).rowCount).toBe(12);

    const questionRes = await postAuthedMcp(daveToken, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
    });
    expect((questionRes.body.result?.structuredContent as { rowCount: number }).rowCount).toBe(12);

    // Eve-only customer must be unreachable through Dave's write tool: the
    // "not found" error is identical whether the row is missing or belongs to
    // another company.
    const crossProbe = await postAuthedMcp(daveToken, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "EVE-ONLY-CUST", items: [{ productId: "PROD-01", quantity: 1 }] },
      },
    });
    expect(crossProbe.body.result?.isError).toBe(true);
    expect((crossProbe.body.result?.content as Array<{ text: string }>)[0]!.text).toContain(
      'Customer "EVE-ONLY-CUST" was not found in your company',
    );

    // WITH CHECK refuses writing another company's row (correct policy).
    await expect(
      forTenant(connectorUrl, daveOrg, async (client) => {
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'MATRIX-BLOCKED', 'CUST-01', '2026-06-20');",
          [eveOrg],
        );
      }),
    ).rejects.toThrow(/row-level security/i);

    // Dave's own write still works (USING and WITH CHECK both pass).
    const daveWrite = await postAuthedMcp(daveToken, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "CUST-01", items: [{ productId: "PROD-02", quantity: 2 }] },
      },
    });
    expect(daveWrite.body.result?.isError ?? false).toBe(false);

    // --- 3. Planted bug 1: a policy with WITH CHECK true ---
    // Planted and probed inside ONE transaction on ONE owner connection, then
    // ROLLBACK: Postgres DDL is transactional, so even a crashed test leaves
    // the real policy untouched. The owner can SET ROLE to the connector role
    // (membership granted inside the same transaction) to probe as the role
    // the Worker actually uses â€” the owner itself would bypass RLS anyway.
    let plantedLeakObserved: boolean | undefined;
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("DROP POLICY IF EXISTS tenant_isolation ON public.orders;");
        await client.query(
          `CREATE POLICY planted_bug ON public.orders
             FOR ALL TO PUBLIC
             USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
             WITH CHECK (true);`,
        );
        await client.query("GRANT stockroom_app TO CURRENT_USER;");
        await client.query("SET ROLE stockroom_app;");

        // As Dave's session, write a row that belongs to Eve â€” allowed by the
        // planted WITH CHECK (true).
        await client.query("SELECT set_config('app.tenant_id', $1, true);", [daveOrg]);
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'MATRIX-BUG-1', 'CUST-01', '2026-06-21');",
          [eveOrg],
        );

        // The matrix, acting as Eve, now sees a row nobody in Eve's company
        // created â€” that is the catch.
        await client.query("SELECT set_config('app.tenant_id', $1, true);", [eveOrg]);
        const seen = await client.query<{ n: string }>(
          "SELECT count(*) AS n FROM public.orders WHERE org_id = $1 AND order_id = 'MATRIX-BUG-1';",
          [eveOrg],
        );
        plantedLeakObserved = Number(seen.rows[0]!.n) === 1;
      } finally {
        await client.query("ROLLBACK").catch(() => {});
      }
    });
    expect(plantedLeakObserved, "the matrix must catch the WITH CHECK (true) plant").toBe(true);

    // Bug removed (ROLLBACK restored the real policy): the same write is now
    // refused, which the matrix also asserts.
    await expect(
      forTenant(connectorUrl, daveOrg, async (client) => {
        await client.query(
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'MATRIX-BUG-1', 'CUST-01', '2026-06-21');",
          [eveOrg],
        );
      }),
    ).rejects.toThrow(/row-level security/i);

    // --- 4. Planted bug 2: a query outside forTenant ---
    // Same fixed query, run without a company set: FORCE RLS fails closed and
    // the company's own rows disappear. The matrix (which expects to see them)
    // catches this.
    const outsideForTenant = await withPgClient(connectorUrl, async (client) => {
      const res = await client.query<{ order_id: string }>(
        "SELECT order_id FROM public.orders WHERE org_id = $1;",
        [daveOrg],
      );
      return res.rows;
    });
    expect(outsideForTenant, "the matrix catches the missing company setting").toHaveLength(0);

    // Bug removed: the same query inside forTenant sees Dave's rows again.
    const insideForTenant = await forTenant(connectorUrl, daveOrg, async (client) => {
      const res = await client.query<{ order_id: string }>(
        "SELECT order_id FROM public.orders WHERE org_id = $1;",
        [daveOrg],
      );
      return res.rows;
    });
    expect(insideForTenant.length).toBeGreaterThan(0);

    // --- 5. Planted bug 3: a query with no org_id filter ---
    // Run inside forTenant (so the company IS set): row-level security still
    // hides every other company's rows, so the matrix sees a clean, plausible
    // result and CANNOT catch the missing filter.
    const noOrgFilter = await forTenant(connectorUrl, daveOrg, async (client) => {
      const res = await client.query<{ org_id: string }>(
        "SELECT org_id FROM public.orders;",
      );
      return res.rows;
    });
    expect(noOrgFilter.length).toBeGreaterThan(0);
    expect(
      noOrgFilter.every((r) => r.org_id === daveOrg),
      "matrix-style check passes even though the query has no org_id filter",
    ).toBe(true);

    // The query check â€” a search for a parameterized org_id filter on every
    // business SELECT â€” catches what the matrix cannot.
    // A business SELECT over public tables is tenant-scoped only if it filters
    // by a parameterized org_id, or (inside a correlated subquery) joins to a
    // row that already is.
    const assertOrgScopedSelect = (sql: string) => {
      expect(
        /org_id\s*=\s*(\$\d+|[A-Za-z_]\w*\.org_id)/.test(sql),
        `business SELECT lacks a parameterized org_id filter:\n${sql}`,
      ).toBe(true);
    };
    expect(() => assertOrgScopedSelect("SELECT org_id FROM public.orders;")).toThrow(/org_id filter/);
    expect(() => assertOrgScopedSelect("SELECT 1 FROM public.order_items pf WHERE pf.org_id = o.org_id")).not.toThrow();

    // And the same check runs against the real tool source: every fixed SELECT
    // over public tables must carry an org_id = $N filter, and every INSERT
    // must carry org_id (WITH CHECK alone would not be enough to notice a
    // missing tenant column in application code).
    const source = mcpServerSource;
    const selectBlocks = source.match(/SELECT[\s\S]*?FROM public\.[^;`]*[;`]/g) ?? [];
    expect(selectBlocks.length).toBeGreaterThan(10);
    for (const block of selectBlocks) {
      assertOrgScopedSelect(block);
    }
    const insertBlocks = source.match(/INSERT INTO public\.[^;`]*[;`]/g) ?? [];
    expect(insertBlocks.length).toBeGreaterThan(0);
    for (const block of insertBlocks) {
      expect(/org_id/.test(block), `INSERT lacks org_id:\n${block}`).toBe(true);
    }
  },
  120_000,
);

it(
  "a removed member's token stops working on the next call",
  async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const frank = await signUpUser("frank-step08@stockroom.test", "Frank", "Password123!");
    const frankOrg = (
      await appEnv.DB
        .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
        .bind(frank.userId)
        .first<{ organizationId: string }>()
    )!.organizationId;
    const token = await mintOAuthAccessToken(clientId, frank.cookie);

    // While the membership row exists, the token works.
    const before = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(before.status).toBe(200);
    expect(before.body.error).toBeUndefined();

    // Remove the membership (what an admin's "remove member" action does).
    await appEnv.DB
      .prepare('DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
      .bind(frank.userId, frankOrg)
      .run();

    // The same token now fails: membership is re-checked from D1 on every
    // request, so the JWT's age never keeps a removed member active.
    const after = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 1 } },
    });
    expect(after.status).toBe(403);
    expect(after.body.error?.message).toContain("no longer active");
  },
  60_000,
);

it(
  "a demoted admin is refused the admin-only tool on the next call",
  async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const grace = await signUpUser("grace-step08@stockroom.test", "Grace", "Password123!");
    const graceOrg = (
      await appEnv.DB
        .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
        .bind(grace.userId)
        .first<{ organizationId: string }>()
    )!.organizationId;
    const token = await mintOAuthAccessToken(clientId, grace.cookie);

    // Grace's personal company makes her an admin, so the admin tool works.
    const asAdmin = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(asAdmin.body.result?.isError ?? false).toBe(false);
    expect(
      (asAdmin.body.result?.structuredContent as { members: unknown[] }).members,
    ).toHaveLength(1);

    // Demote her: the role is re-read from D1 on every request, not trusted
    // from anything captured when the token was minted.
    await appEnv.DB
      .prepare('UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3')
      .bind("member", grace.userId, graceOrg)
      .run();

    const asMember = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(asMember.body.result?.isError).toBe(true);
    expect((asMember.body.result?.content as Array<{ text: string }>)[0]!.text).toContain(
      "403 Forbidden",
    );
  },
  60_000,
);

it(
  "a tool argument that names another company is rejected",
  async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const mallory = await signUpUser("mallory-step08@stockroom.test", "Mallory", "Password123!");
    const malloryOrg = (
      await appEnv.DB
        .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 LIMIT 1')
        .bind(mallory.userId)
        .first<{ organizationId: string }>()
    )!.organizationId;
    const token = await mintOAuthAccessToken(clientId, mallory.cookie);

    // Without the extra argument the same call succeeds (her company has no
    // orders yet), which proves the rejection below is caused by the argument.
    const clean = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5 } },
    });
    expect(clean.body.result?.isError ?? false).toBe(false);

    // org_id is not a parameter of any tool: strict input schemas reject the
    // argument before the handler runs, so no company can be named as input.
    const spoof = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 5, orgId: "org_someone_else" },
      },
    });
    expect(spoof.body.result?.isError).toBe(true);
    expect((spoof.body.result?.content as Array<{ text: string }>)[0]!.text).toContain(
      "Input validation error",
    );
    expect(spoof.body.result?.structuredContent).toBeUndefined();

    // Same for a write tool: the rejected call never reaches the database.
    const spoofWrite = await postAuthedMcp(token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customerId: "CUST-01",
          items: [{ productId: "PROD-01", quantity: 1 }],
          userId: "user_someone_else",
        },
      },
    });
    expect(spoofWrite.body.result?.isError).toBe(true);
    expect(spoofWrite.body.result?.structuredContent).toBeUndefined();
    expect(malloryOrg).toBeTruthy();
  },
  60_000,
);
  it("manages company settings and invitations without crossing tenants", async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const admin = await signUpUser("admin-company-step08@stockroom.test", "Admin", "Password123!");
    const invitee = await signUpUser("invitee-company-step08@stockroom.test", "Invitee", "Password123!");
    const adminOrg = (await appEnv.DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1').bind(admin.userId).first<{ organizationId: string }>())!.organizationId;
    const inviteeOrg = (await appEnv.DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1').bind(invitee.userId).first<{ organizationId: string }>())!.organizationId;
    const adminToken = await mintOAuthAccessToken(clientId, admin.cookie);
    const inviteeToken = await mintOAuthAccessToken(clientId, invitee.cookie);
    const call = (token: string, name: string, args: Record<string, unknown> = {}) => postAuthedMcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

    const listed = await postAuthedMcp(adminToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    for (const name of ["list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member"]) expect(listed.body.result?.tools?.some((tool) => tool.name === name)).toBe(true);
    expect(listed.body.result?.tools?.find((tool) => tool.name === "remove_member")?.annotations?.destructiveHint).toBe(true);
    expect(listed.body.result?.tools?.find((tool) => tool.name === "get_company_settings")?.annotations?.readOnlyHint).toBe(true);
    for (const name of ["search_sales_policy", "find_products"]) {
      expect(listed.body.result?.tools?.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
    expect(listed.body.result?.tools?.find((tool) => tool.name === "add_policy_document")?.annotations?.destructiveHint).toBe(true);
    expect((await call(adminToken, "search_sales_policy", { question: "What is our return policy?", orgId: inviteeOrg })).body.result?.isError).toBe(true);
    const mine = await call(adminToken, "list_my_companies");
    expect(mine.body.result?.structuredContent?.companies).toEqual(expect.arrayContaining([expect.objectContaining({ organizationId: adminOrg, active: true })]));

    const defaults = await call(adminToken, "get_company_settings");
    expect(defaults.body.result?.structuredContent?.currency).toBe("USD");
    const updated = await call(adminToken, "update_company_settings", { currency: "PKR", salesThreshold: 100 });
    expect(updated.body.result?.structuredContent?.currency).toBe("PKR");
    expect(await appEnv.SETTINGS_KV.get(`org:${adminOrg}:settings`)).toBeNull();
    expect((await call(adminToken, "get_company_settings")).body.result?.structuredContent?.salesThreshold).toBe(100);
    expect(await appEnv.SETTINGS_KV.get(`org:${adminOrg}:settings`)).not.toBeNull();
    expect((await call(adminToken, "update_company_settings", { fiscalYearStart: "04-01" })).body.result?.structuredContent).toEqual(expect.objectContaining({ currency: "PKR", fiscalYearStart: "04-01", salesThreshold: 100 }));
    expect((await call(inviteeToken, "get_company_settings")).body.result?.structuredContent?.currency).toBe("USD");
    expect(await appEnv.SETTINGS_KV.get(`org:${inviteeOrg}:settings`)).not.toBeNull();

    const unauthorizedSwitch = await SELF.fetch("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost", Cookie: invitee.cookie },
      body: JSON.stringify({ organizationId: adminOrg }),
    });
    expect(unauthorizedSwitch.ok).toBe(false);

    const invitation = await call(adminToken, "invite_member", { email: "invitee-company-step08@stockroom.test", role: "member" });
    const invitationId = invitation.body.result?.structuredContent?.invitationId as string;
    expect(invitationId).toBeTruthy();
    expect((await call(adminToken, "invite_member", { email: "invitee-company-step08@stockroom.test", role: "member" })).body.result?.isError).toBe(true);
    expect((await call(adminToken, "invite_member", { email: "admin-company-step08@stockroom.test", role: "member" })).body.result?.isError).toBe(true);
    const noSession = await SELF.fetch("http://localhost/invite", { redirect: "manual" });
    expect(noSession.status).toBe(302);
    const wrongEmail = await SELF.fetch("http://localhost/invite/accept", { method: "POST", headers: { Cookie: admin.cookie }, body: new URLSearchParams({ invitationId }), redirect: "manual" });
    expect(wrongEmail.headers.get("location")).toContain("error=");
    await appEnv.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?1').bind(invitee.userId).run();
    const accepted = await SELF.fetch("http://localhost/invite/accept", { method: "POST", headers: { Cookie: invitee.cookie }, body: new URLSearchParams({ invitationId }), redirect: "manual" });
    expect(accepted.headers.get("location")).toContain("accepted=1");
    expect(await appEnv.DB.prepare('SELECT "id" FROM "member" WHERE "organizationId" = ?1 AND "userId" = ?2').bind(adminOrg, invitee.userId).first()).toBeTruthy();
    await appEnv.DB.prepare('UPDATE "session" SET "activeOrganizationId" = ?1 WHERE "userId" = ?2').bind(adminOrg, invitee.userId).run();
    const joinedToken = await mintOAuthAccessToken(clientId, invitee.cookie, adminOrg);
    expect((await call(joinedToken, "update_company_settings", { currency: "EUR" })).body.result?.isError).toBe(true);
    expect((await call(joinedToken, "invite_member", { email: "someone@stockroom.test", role: "member" })).body.result?.isError).toBe(true);
    const deniedPolicy = await call(joinedToken, "add_policy_document", {
      documentId: "discounts", name: "Discounts", content: "1. Members cannot edit this rule.",
    });
    expect(deniedPolicy.body.result?.isError).toBe(true);
    expect(deniedPolicy.body.result?.content?.[0]?.text).toContain("403 Forbidden");
    expect((await call(joinedToken, "remove_member", { email: "admin-company-step08@stockroom.test" })).body.result?.isError).toBe(true);
    expect((await call(adminToken, "remove_member", { userId: invitee.userId })).body.result?.isError).toBe(true);
    expect((await call(joinedToken, "get_company_settings")).body.result?.structuredContent?.currency).toBe("PKR");
    expect((await call(adminToken, "remove_member", { email: "admin-company-step08@stockroom.test" })).body.result?.isError).toBe(true);
    expect((await call(adminToken, "remove_member", { email: "invitee-company-step08@stockroom.test" })).body.result?.structuredContent?.removedEmail).toBe("invitee-company-step08@stockroom.test");
    expect((await call(joinedToken, "get_company_settings")).status).toBe(403);
    await withPgClient(appEnv.DATABASE_URL, async (client) => { await client.query("DELETE FROM public.company_settings WHERE org_id = ANY($1::text[])", [[adminOrg, inviteeOrg]]); });
  }, 120_000);
});
