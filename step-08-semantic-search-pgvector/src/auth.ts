import { cimd } from "@better-auth/cimd";
import { classifyHost } from "@better-auth/core/utils/host";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

export const ORG_CLAIM = "https://stockroom.example/org_id";

export interface AppEnv extends Env {
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
  CONNECTOR_DATABASE_URL: string;
  TENANT_DATABASE_URL_HYPERDRIVE_TENANT_DEMO: string;
  BETTER_AUTH_URL?: string;
  TEST_EMBEDDER?: string;
}

export interface CallerIdentity {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  name: string;
}

export interface CompanyMemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Create a personal company (with the user as admin) on first sign-up/sign-in
 * if the user does not yet belong to any organization.
 */
export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string },
): Promise<string> {
  const existing = await db
    .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" ASC LIMIT 1')
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing) {
    return existing.organizationId;
  }

  const orgId = shortId("org");
  const memberId = shortId("mem");
  const now = new Date().toISOString();
  const displayName = user.name?.trim() || user.email.split("@")[0] || "Personal";
  const orgName = `${displayName}'s Workspace`;
  const slug = `personal-${user.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12)}-${orgId.slice(-6)}`;

  await db.batch([
    db
      .prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)',
      )
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)',
      )
      .bind(memberId, orgId, user.id, "admin", now),
  ]);

  return orgId;
}

/**
 * Look up the user's current membership and role in D1 on every request so
 * role changes or removals take effect immediately on the next tool call.
 */
export async function getActiveMembership(
  db: D1Database,
  userId: string,
  orgId: string,
): Promise<CallerIdentity | null> {
  const row = await db
    .prepare(
      `SELECT m."organizationId" AS orgId,
              o."name" AS orgName,
              m."role" AS role,
              u."id" AS userId,
              u."email" AS email,
              u."name" AS name
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."userId" = ?1 AND m."organizationId" = ?2
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<CallerIdentity>();

  return row ?? null;
}

export async function listUserOrganizations(
  db: D1Database,
  userId: string,
): Promise<Array<{ organizationId: string; name: string; role: string }>> {
  const result = await db
    .prepare(
      `SELECT m."organizationId" AS organizationId,
              o."name" AS name,
              m."role" AS role
       FROM "member" m
       INNER JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ?1
       ORDER BY m."createdAt" ASC`,
    )
    .bind(userId)
    .all<{ organizationId: string; name: string; role: string }>();

  return result.results ?? [];
}

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMemberRow[]> {
  const result = await db
    .prepare(
      `SELECT u."id" AS userId,
              u."name" AS name,
              u."email" AS email,
              m."role" AS role,
              m."createdAt" AS joinedAt
       FROM "member" m
       INNER JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?1
       ORDER BY m."createdAt" ASC`,
    )
    .bind(orgId)
    .all<CompanyMemberRow>();

  return result.results ?? [];
}

/**
 * Worker-safe CIMD metadata fetcher. Rejects non-HTTPS URLs, non-GET/HEAD
 * methods, private/non-public IP literals, and never follows redirects.
 */
const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new TypeError("CIMD transport requires an HTTPS URL");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("CIMD transport supports only GET and HEAD");
  }

  const hostClass = classifyHost(url.hostname);
  if (hostClass.literal !== "fqdn" && hostClass.kind !== "public") {
    throw new TypeError("Metadata hostname must be public-routable");
  }

  return fetch(request, { redirect: "manual" });
};

/**
 * Resolve the canonical origin for the current request (preferring BETTER_AUTH_URL
 * if configured, otherwise deriving from the incoming request URL).
 */
export function resolveOrigin(request: Request, env: AppEnv): string {
  if (env.BETTER_AUTH_URL) {
    return new URL(env.BETTER_AUTH_URL).origin;
  }
  return new URL(request.url).origin;
}

/**
 * Build a Better Auth instance bound to D1, the Organization plugin, and the
 * MCP OAuth 2.1 + CIMD + DCR-fallback plugins.
 */
export function createAuth(env: AppEnv, origin: string) {
  const resource = `${origin}/mcp`;

  return betterAuth({
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    emailAndPassword: {
      enabled: true,
    },
    trustedOrigins: [origin, "https://claude.ai", "https://chatgpt.com"],
    // Disable jwt()'s /token route so it never collides with OAuth /oauth2/token.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalOrganization(env.DB, {
              id: user.id,
              name: user.name,
              email: user.email,
            });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const memberships = await listUserOrganizations(env.DB, session.userId);
            const firstOrgId = memberships[0]?.organizationId;
            return {
              data: {
                ...session,
                ...(firstOrgId ? { activeOrganizationId: firstOrgId } : {}),
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization({
        creatorRole: "admin",
      }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        scopes: ["openid", "profile", "email", "offline_access", "mcp:tools"],
        // Keep Dynamic Client Registration enabled as a fallback for clients that do not yet use CIMD.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ session, isContinuation }) => {
            let memberships = await listUserOrganizations(env.DB, session.userId);
            if (memberships.length === 0) {
              const userRow = await env.DB
                .prepare('SELECT "id", "name", "email" FROM "user" WHERE "id" = ?1 LIMIT 1')
                .bind(session.userId)
                .first<{ id: string; name: string | null; email: string }>();
              if (userRow) {
                const orgId = await ensurePersonalOrganization(env.DB, userRow);
                await env.DB
                  .prepare('UPDATE "session" SET "activeOrganizationId" = ?1 WHERE "id" = ?2')
                  .bind(orgId, session.id)
                  .run();
                return false;
              }
              return true;
            }

            const activeOrgId = session.activeOrganizationId as string | null | undefined;
            const hasValidActive = memberships.some((m) => m.organizationId === activeOrgId);

            if (memberships.length === 1) {
              const onlyOrg = memberships[0]!;
              if (!hasValidActive) {
                await env.DB
                  .prepare('UPDATE "session" SET "activeOrganizationId" = ?1 WHERE "id" = ?2')
                  .bind(onlyOrg.organizationId, session.id)
                  .run();
              }
              return false;
            }

            // For multi-company users, prompt selection unless returning with a valid org selected.
            return !isContinuation || !hasValidActive;
          },
          consentReferenceId: ({ session }) =>
            (session.activeOrganizationId as string | null | undefined) ?? undefined,
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          let targetOrgId = referenceId;
          if (!targetOrgId) {
            const memberships = await listUserOrganizations(env.DB, user.id);
            targetOrgId = memberships[0]?.organizationId;
          }
          if (!targetOrgId) {
            throw new Error("User does not belong to any company");
          }
          const active = await getActiveMembership(env.DB, user.id, targetOrgId);
          if (!active) {
            throw new Error("User is not a member of the selected company");
          }
          return {
            [ORG_CLAIM]: active.orgId,
          };
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
