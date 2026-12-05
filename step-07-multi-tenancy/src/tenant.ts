import type { CallerIdentity } from "./auth";

/**
 * Which isolation tier a company's data lives behind (TENANCY.md). The tier
 * is a property of the company resolved from the verified token, never from
 * tool input, so a model cannot talk its way into another tier.
 */
export type TenantTier = "shared" | "enterprise";

/**
 * The one context every tool, resource and prompt handler receives for a
 * request. Built once per request in index.ts from the verified token plus a
 * fresh membership re-check, and closed over by every handler.
 */
export interface TenantContext {
  orgId: string;
  orgName: string;
  userId: string;
  role: string;
  tier: TenantTier;
}

/**
 * Carried on every queue message, Workflow run, task and event so background
 * work knows which company it is acting for — and re-checks before acting.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/**
 * Build the tenant context from the verified caller. The tier defaults to
 * "shared"; step 7's tenant router (prompt 4) passes the looked-up tier for
 * enterprise companies.
 */
export function resolveTenant(caller: CallerIdentity, tier: TenantTier = "shared"): TenantContext {
  if (!caller.orgId || !caller.userId) {
    throw new Error("Tenant requires a verified company and user");
  }
  return {
    orgId: caller.orgId,
    orgName: caller.orgName,
    userId: caller.userId,
    role: caller.role,
    tier,
  };
}

/**
 * Build a KV key (or cache entry, or log field) that is namespaced by the
 * company: org:<orgId>:... Two companies can never share an entry because the
 * verified company id is part of every key.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * Build a Durable Object name from the verified company and user ids only
 * (org:<orgId>:user:<userId>), never from tool input.
 */
export function tenantObjectName(ctx: TenantContext): string {
  return ["org", ctx.orgId, "user", ctx.userId].join(":");
}

/**
 * Stamp a background message with the tenant envelope. The handler that
 * receives it re-checks membership before any consequential action, because
 * the user may have been removed since the work began.
 */
export function tenantEnvelope(ctx: TenantContext, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/** Type guard for handlers that receive a message from a queue or workflow. */
export function isTenantEnvelope(value: unknown): value is TenantEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.orgId === "string" &&
    v.orgId.length > 0 &&
    typeof v.userId === "string" &&
    v.userId.length > 0 &&
    typeof v.requestId === "string" &&
    v.requestId.length > 0
  );
}
