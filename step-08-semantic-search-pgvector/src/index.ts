import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import {
  ORG_CLAIM,
  createAuth,
  getActiveMembership,
  listUserOrganizations,
  resolveOrigin,
  type AppEnv,
  type AppAuth,
} from "./auth";
import {
  renderConsentPage,
  renderSelectOrganizationPage,
  renderSignInPage,
  renderInvitePage,
} from "./auth-pages";
import { createAuthenticatedMcpServer } from "./mcp-server";
import { resolveTenant, type TenantContext } from "./tenant";
import { resolveTenantRoute } from "./tenant-router";

interface McpRequestContext {
  env: AppEnv;
  tenant: TenantContext;
  databaseUrl: string;
  auth: AppAuth;
}

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();

// Create the stateless MCP handler once at module level; per-request tenant & bindings
// flow cleanly through AsyncLocalStorage.
const mcpHandler = createMcpHandler(
  () => {
    const context = requestContextStorage.getStore();
    if (!context) {
      throw new Error("Missing authenticated MCP request context");
    }
    return createAuthenticatedMcpServer({
      databaseUrl: context.databaseUrl,
      db: context.env.DB,
      tenant: context.tenant,
      env: context.env,
      auth: context.auth,
    });
  },
  { route: "/mcp" },
);

/**
 * The Worker reaches Neon through Hyperdrive in production (pooled, cached
 * queries disabled) and falls back to the connector role's direct URL in local
 * dev and tests. It never connects as the owner role: neondb_owner has
 * BYPASSRLS, so an owner connection would skip every row-level security policy.
 */
function resolveBusinessDatabaseUrl(env: AppEnv): string {
  return env.HYPERDRIVE?.connectionString ?? env.CONNECTOR_DATABASE_URL ?? "";
}

function withDiscoveryCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mcpCorsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
      "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
      "Access-Control-Max-Age": "86400",
    },
  });
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
      return new Response("Server misconfigured: BETTER_AUTH_SECRET must be at least 32 characters.", {
        status: 500,
      });
    }
    if (!resolveBusinessDatabaseUrl(env)) {
      return new Response(
        "Server misconfigured: HYPERDRIVE (production) or CONNECTOR_DATABASE_URL (local/tests) is required.",
        { status: 500 },
      );
    }

    const url = new URL(request.url);
    const origin = resolveOrigin(request, env);
    const auth = createAuth(env, origin);

    if (request.method === "OPTIONS" && (url.pathname === "/mcp" || url.pathname.startsWith("/.well-known/"))) {
      return mcpCorsPreflight();
    }

    // OAuth 2.0 Authorization Server & OpenID Connect discovery at root and /api/auth paths.
    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/oauth-authorization-server/api/auth"
    ) {
      const response = await oauthProviderAuthServerMetadata(auth)(request);
      return withDiscoveryCors(response);
    }

    if (
      url.pathname === "/.well-known/openid-configuration" ||
      url.pathname === "/.well-known/openid-configuration/api/auth"
    ) {
      const response = await oauthProviderOpenIdConfigMetadata(auth)(request);
      return withDiscoveryCors(response);
    }

    // RFC 9728 Protected Resource Metadata served by @better-auth/mcp's onRequest hook.
    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      const response = await auth.handler(request);
      return withDiscoveryCors(response);
    }

    // Interactive OAuth sign-in, company selection, and consent UI pages.
    if (url.pathname === "/sign-in" && request.method === "GET") {
      return renderSignInPage();
    }

    if (url.pathname === "/select-organization" && request.method === "GET") {
      const sessionData = await auth.api.getSession({ headers: request.headers });
      if (!sessionData?.user) {
        return Response.redirect(`${origin}/sign-in${url.search}`, 302);
      }
      const orgs = await listUserOrganizations(env.DB, sessionData.user.id);
      return renderSelectOrganizationPage(orgs);
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      const sessionData = await auth.api.getSession({ headers: request.headers });
      let companyName: string | undefined;
      const activeOrgId = sessionData?.session?.activeOrganizationId as string | null | undefined;
      if (sessionData?.user && activeOrgId) {
        const active = await getActiveMembership(env.DB, sessionData.user.id, activeOrgId);
        companyName = active?.orgName;
      }
      return renderConsentPage(url, companyName);
    }

    if (url.pathname === "/invite" && request.method === "GET") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) return Response.redirect(`${origin}/sign-in`, 302);
      const adapter = (await auth.$context).adapter;
      const invitations = await adapter.findMany<{ id: string; organizationId: string; email: string; role: string; expiresAt: Date }>({ model: "invitation", where: [{ field: "email", value: session.user.email, mode: "insensitive" }, { field: "status", value: "pending" }] });
      const live = invitations.filter((invitation) => new Date(invitation.expiresAt).getTime() > Date.now());
      const entries = await Promise.all(live.map(async (invitation) => {
        const organization = await adapter.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
        return { id: invitation.id, companyName: organization?.name ?? "Company", role: invitation.role };
      }));
      return renderInvitePage(entries, session.user.emailVerified === true, url.searchParams.get("accepted") === "1", url.searchParams.get("error"));
    }

    if (url.pathname === "/invite/accept" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) return Response.redirect(`${origin}/sign-in`, 302);
      const form = await request.formData();
      const invitationId = form.get("invitationId");
      const fail = (message: string) => Response.redirect(`${origin}/invite?error=${encodeURIComponent(message)}`, 302);
      if (typeof invitationId !== "string" || !invitationId) return fail("Invitation ID is missing.");
      if (!session.user.emailVerified) return fail("Verify your email before accepting an invitation.");
      const adapter = (await auth.$context).adapter;
      const invitation = await adapter.findOne<{ email: string; status: string; expiresAt: Date }>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
      if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt).getTime() <= Date.now() || invitation.email.toLowerCase() !== session.user.email.toLowerCase()) return fail("Invitation is invalid, expired, or belongs to another email.");
      try {
        await auth.api.acceptInvitation({ body: { invitationId }, headers: request.headers });
        return Response.redirect(`${origin}/invite?accepted=1`, 302);
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Could not accept invitation.");
      }
    }

    // Better Auth endpoints (/api/auth/*)
    if (url.pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    // Protected MCP endpoint
    if (url.pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : undefined;
          const rawOrgId = claims[ORG_CLAIM];
          const orgId = typeof rawOrgId === "string" ? rawOrgId : undefined;

          if (!userId || !orgId) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message: "Access token is missing user or company identity claims.",
                },
                id: null,
              },
              { status: 403 },
            );
          }

          // Re-check membership and current role in D1 on every request.
          const caller = await getActiveMembership(env.DB, userId, orgId);
          if (!caller) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message: "Forbidden: your membership in this company is no longer active.",
                },
                id: null,
              },
              { status: 403 },
            );
          }

          // Route the request to this company's database (shared Hyperdrive
          // config, or the dedicated one for an enterprise company), then
          // resolve the tenant context once per request. Every tool handler
          // closes over it and no tool ever accepts org_id or user_id input.
          const route = await resolveTenantRoute(env, orgId);
          const tenant = resolveTenant(caller, route.tier);

          return requestContextStorage.run(
            {
              env,
              tenant,
              databaseUrl: route.databaseUrl,
              auth,
            },
            () => mcpHandler(authedRequest, env, ctx),
          );
        },
        {
          resource: `${origin}/mcp`,
          challengeScopes: ["openid", "profile", "email", "mcp:tools"],
        },
      );

      const response = await protectedMcp(request);
      if (response.status === 401 || response.status === 403) {
        return withDiscoveryCors(response);
      }
      return response;
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<AppEnv>;
