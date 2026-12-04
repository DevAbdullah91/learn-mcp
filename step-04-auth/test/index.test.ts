import { applyD1Migrations, SELF, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string }>;
    contents?: Array<{ uri: string; text?: string }>;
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
      client_name: "Vitest MCP Client",
      redirect_uris: ["http://localhost/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email mcp:tools",
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  expect(body.client_id).toBeTruthy();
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
  const cookie = mergeCookies("", getSetCookies(res.headers));
  return { userId: data.user.id, cookie };
}

async function mintOAuthAccessToken(
  clientId: string,
  cookie: string,
  selectedOrgId?: string,
): Promise<string> {
  if (selectedOrgId) {
    const activeRes = await SELF.fetch("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: cookie,
      },
      body: JSON.stringify({ organizationId: selectedOrgId }),
    });
    expect(activeRes.status).toBe(200);
    cookie = mergeCookies(cookie, getSetCookies(activeRes.headers));
  }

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

  let nextRes = await SELF.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: { Cookie: cookie },
    redirect: "manual",
  });
  expect(nextRes.status).toBe(302);
  cookie = mergeCookies(cookie, getSetCookies(nextRes.headers));

  let location = new URL(nextRes.headers.get("location")!, "http://localhost");
  if (location.pathname === "/select-organization") {
    const oauthQuery = buildSignedOAuthQuery(location.search);
    const contRes = await SELF.fetch("http://localhost/api/auth/oauth2/continue", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: cookie,
      },
      body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
    });
    expect(contRes.status).toBe(200);
    cookie = mergeCookies(cookie, getSetCookies(contRes.headers));
    const contData = (await contRes.json()) as { url: string };
    location = new URL(contData.url, "http://localhost");
  }

  expect(location.pathname).toBe("/consent");
  const consentOauthQuery = buildSignedOAuthQuery(location.search);
  const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost",
      Cookie: cookie,
    },
    body: JSON.stringify({ accept: true, oauth_query: consentOauthQuery }),
  });
  expect(consentRes.status).toBe(200);
  const consentBody = (await consentRes.json()) as { url: string };
  const callbackUrl = new URL(consentBody.url);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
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
  expect(tokenJson.access_token).toBeTruthy();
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

  if (response.status !== 200) {
    return {
      status: response.status,
      body: (await response.json()) as JsonRpcResponse,
    };
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return { status: 200, body: (await response.json()) as JsonRpcResponse };
  }

  const bodyText = await response.text();
  const dataLines = bodyText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0 && line !== "[DONE]");

  const lastFrame = dataLines.at(-1);
  if (!lastFrame) {
    throw new Error(`Expected JSON-RPC frame in SSE response, got: ${bodyText}`);
  }
  return { status: 200, body: JSON.parse(lastFrame) as JsonRpcResponse };
}

describe("learn-mcp-step-04 auth, companies, roles, and per-user notes", () => {
  beforeAll(async () => {
    const testEnv = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
  });

  it("rejects unauthenticated /mcp with 401 WWW-Authenticate and serves OAuth + CIMD discovery metadata", async () => {
    const unauth = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");

    const resourceMetaRes = await SELF.fetch(
      "http://localhost/.well-known/oauth-protected-resource/mcp",
    );
    expect(resourceMetaRes.status).toBe(200);
    const resourceMeta = (await resourceMetaRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(resourceMeta.resource).toBe("http://localhost/mcp");
    expect(resourceMeta.authorization_servers[0]).toContain("http://localhost");

    const authMetaRes = await SELF.fetch(
      "http://localhost/.well-known/oauth-authorization-server",
    );
    expect(authMetaRes.status).toBe(200);
    const authMeta = (await authMetaRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
    };
    expect(authMeta.client_id_metadata_document_supported).toBe(true);
    expect(authMeta.registration_endpoint).toContain("/oauth2/register");
  });

  it("isolates notes per user & company, enforces admin role, and revokes removed members immediately", async () => {
    const clientId = await registerTestClient();

    const alice = await signUpUser("alice@stockroom.test", "Alice Admin", "Password123!");
    const bob = await signUpUser("bob@stockroom.test", "Bob Member", "Password123!");

    // Alice got a personal organization on sign-up with role "admin".
    const aliceMembership = await env.DB
      .prepare('SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?1 LIMIT 1')
      .bind(alice.userId)
      .first<{ organizationId: string; role: string }>();
    expect(aliceMembership?.role).toBe("admin");
    const sharedOrgId = aliceMembership!.organizationId;

    // Add Bob to Alice's company as a non-admin "member".
    await env.DB
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
      )
      .bind("mem_bob_shared", sharedOrgId, bob.userId, "member", new Date().toISOString())
      .run();

    const aliceToken = await mintOAuthAccessToken(clientId, alice.cookie, sharedOrgId);
    const bobToken = await mintOAuthAccessToken(clientId, bob.cookie, sharedOrgId);

    // 1. Alice creates a note in the shared company under her own user prefix.
    const createRes = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          category: "pricing",
          title: "Alice private deal note",
          content: "Confidential discount tier for Ali.",
        },
      },
    });
    expect(createRes.status).toBe(200);
    const aliceNoteId = (createRes.body.result?.structuredContent?.note as { id: string }).id;

    // 2. Bob (in the SAME company) cannot list or read Alice's note.
    const bobList = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    expect(bobList.status).toBe(200);
    expect(bobList.body.result?.structuredContent?.totalReturned).toBe(0);

    const bobGet = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: aliceNoteId } },
    });
    expect(bobGet.body.result?.isError).toBe(true);

    const bobReadResource = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: `note://${aliceNoteId}` },
    });
    expect(bobReadResource.body.error).toBeDefined();

    // 3. Role check: Bob (member) cannot call list_company_members; Alice (admin) can.
    const bobMembersCall = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(bobMembersCall.body.result?.isError).toBe(true);
    expect(bobMembersCall.body.result?.content?.[0]?.text).toContain("403 Forbidden");

    const aliceMembersCall = await postAuthedMcp(aliceToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(aliceMembersCall.body.result?.isError).not.toBe(true);
    const members = aliceMembersCall.body.result?.structuredContent?.members as Array<{
      email: string;
      role: string;
    }>;
    expect(members).toHaveLength(2);

    // 4. Removing Bob from the company in D1 revokes his existing JWT on the very next call.
    await env.DB
      .prepare('DELETE FROM "member" WHERE "id" = ?1')
      .bind("mem_bob_shared")
      .run();

    const bobAfterRemoval = await postAuthedMcp(bobToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "list_notes", arguments: {} },
    });
    expect(bobAfterRemoval.status).toBe(403);
  });
});
