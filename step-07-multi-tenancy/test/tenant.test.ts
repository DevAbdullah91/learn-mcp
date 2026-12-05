import { describe, expect, it } from "vitest";
import type { CallerIdentity } from "../src/auth";
import {
  isTenantEnvelope,
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../src/tenant";

const caller: CallerIdentity = {
  userId: "user_alice",
  orgId: "org_alpha",
  orgName: "Alpha Distributors",
  role: "admin",
  email: "alice@alpha.test",
  name: "Alice",
};

describe("tenant helpers", () => {
  it("resolves a tenant from the verified caller, defaulting to the shared tier", () => {
    const ctx = resolveTenant(caller);
    expect(ctx).toEqual({
      orgId: "org_alpha",
      orgName: "Alpha Distributors",
      userId: "user_alice",
      role: "admin",
      tier: "shared",
    });
    expect(resolveTenant(caller, "enterprise").tier).toBe("enterprise");
  });

  it("refuses to resolve without a verified company or user", () => {
    expect(() => resolveTenant({ ...caller, orgId: "" })).toThrow(/verified company and user/);
    expect(() => resolveTenant({ ...caller, userId: "" })).toThrow(/verified company and user/);
  });

  it("prefixes every KV key with the verified company so entries never collide", () => {
    const ctx = resolveTenant(caller);
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(ctx, "cache", "orders")).toBe("org:org_alpha:cache:orders");

    const other = resolveTenant({ ...caller, orgId: "org_beta" });
    expect(tenantKey(other, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it("builds Durable Object names from verified ids only", () => {
    const ctx = resolveTenant(caller);
    expect(tenantObjectName(ctx)).toBe("org:org_alpha:user:user_alice");
    expect(tenantObjectName(resolveTenant({ ...caller, userId: "user_bob" }))).toBe("org:org_alpha:user:user_bob");
  });

  it("stamps background messages with the tenant envelope", () => {
    const ctx = resolveTenant(caller);
    const envelope = tenantEnvelope(ctx, "req_123");
    expect(envelope).toEqual({ orgId: "org_alpha", userId: "user_alice", requestId: "req_123" });
    expect(isTenantEnvelope(envelope)).toBe(true);

    // Handlers reject anything that is not a complete envelope.
    expect(isTenantEnvelope({ orgId: "org_alpha", userId: "user_alice" })).toBe(false);
    expect(isTenantEnvelope({ orgId: "", userId: "u", requestId: "r" })).toBe(false);
    expect(isTenantEnvelope(null)).toBe(false);
    expect(isTenantEnvelope("org_alpha")).toBe(false);
  });
});
