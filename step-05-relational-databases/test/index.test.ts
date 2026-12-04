import { applyD1Migrations, SELF, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppEnv } from "../src/auth";
import { withPgClient } from "../src/db";
import { seedOrgFromDemo } from "../src/seed-org";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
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
      client_name: "Vitest Step 05 Client",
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

async function mintOAuthAccessToken(clientId: string, cookie: string): Promise<string> {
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

  const location = new URL(nextRes.headers.get("location")!, "http://localhost");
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

describe("learn-mcp-step-05 Neon Postgres, 3NF schema, and read-only tools", () => {
  let seededOrgId: string | null = null;

  beforeAll(async () => {
    const testEnv = env as unknown as AppEnv & { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  });

  afterAll(async () => {
    if (!seededOrgId) return;
    const appEnv = env as unknown as AppEnv;
    await withPgClient(appEnv.DATABASE_URL, async (client) => {
      await client.query("DELETE FROM public.order_items WHERE org_id = $1", [seededOrgId]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [seededOrgId]);
      await client.query("DELETE FROM public.products WHERE org_id = $1", [seededOrgId]);
      await client.query("DELETE FROM public.categories WHERE org_id = $1", [seededOrgId]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [seededOrgId]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [seededOrgId]);
    });
  }, 15_000);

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

  it(
    "exposes schema, answers business questions per tenant, and surfaces flat-table anomalies",
    async () => {
    const appEnv = env as unknown as AppEnv;
    const clientId = await registerTestClient();
    const alice = await signUpUser("alice-step05@stockroom.test", "Alice", "Password123!");
    const bob = await signUpUser("bob-step05@stockroom.test", "Bob", "Password123!");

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
  30_000,
);
});
