import type { McpRequestContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vite-plus/test";
import {
	tenantEnvelope,
	tenantKey,
	tenantObjectName,
	type TenantContext,
} from "../src/tenant.ts";

function mockContext(tenant: TenantContext): McpRequestContext {
	return {
		authInfo: {
			extra: { tenant },
		},
	} as unknown as McpRequestContext;
}

function sharedTenant(orgId: string, userId: string): TenantContext {
	return {
		orgId,
		userId,
		role: "member",
		tier: "shared",
		databaseBinding: "SHARED_HYPERDRIVE",
	};
}

function enterpriseTenant(orgId: string, userId: string): TenantContext {
	return {
		orgId,
		userId,
		role: "admin",
		tier: "enterprise",
		databaseBinding: "ENTERPRISE_HYPERDRIVE",
	};
}

describe("tenantKey", () => {
	it("builds org-scoped KV keys", () => {
		const ctx = mockContext(sharedTenant("org_abc", "user_1"));
		expect(tenantKey(ctx, "settings")).toBe("org:org_abc:settings");
		expect(tenantKey(ctx, "settings", "currency")).toBe(
			"org:org_abc:settings:currency",
		);
	});

	it("never produces a bare key shared across companies", () => {
		const a = tenantKey(mockContext(sharedTenant("org_a", "u1")), "settings");
		const b = tenantKey(mockContext(sharedTenant("org_b", "u2")), "settings");
		expect(a).not.toBe(b);
		expect(a).toMatch(/^org:org_a:/);
		expect(b).toMatch(/^org:org_b:/);
	});
});

describe("tenantObjectName", () => {
	it("builds org-scoped Durable Object names", () => {
		const ctx = mockContext(sharedTenant("org_abc", "user_1"));
		expect(tenantObjectName(ctx)).toBe("org:org_abc:user:user_1");
	});

	it("differs across companies and users", () => {
		const a = tenantObjectName(mockContext(sharedTenant("org_a", "u1")));
		const b = tenantObjectName(mockContext(sharedTenant("org_a", "u2")));
		const c = tenantObjectName(mockContext(sharedTenant("org_b", "u1")));
		expect(a).not.toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(/^org:org_a:user:/);
		expect(c).toMatch(/^org:org_b:user:/);
	});
});

describe("tenantEnvelope", () => {
	it("builds a tenant envelope for background work", () => {
		const ctx = mockContext(sharedTenant("org_abc", "user_1"));
		const envelope = tenantEnvelope(ctx, "req_123");
		expect(envelope).toEqual({
			orgId: "org_abc",
			userId: "user_1",
			requestId: "req_123",
		});
	});

	it("carries the calling company so handlers can re-check rights", () => {
		const ctx = mockContext(enterpriseTenant("org_x", "user_y"));
		expect(tenantEnvelope(ctx, "r").orgId).toBe("org_x");
		expect(tenantEnvelope(ctx, "r").userId).toBe("user_y");
	});
});

describe("tenant helpers require a verified context", () => {
	it("tenantKey throws without authInfo", () => {
		expect(() =>
			tenantKey(undefined as unknown as McpRequestContext, "settings"),
		).toThrow("Missing verified tenant context");
	});

	it("tenantObjectName throws without authInfo", () => {
		expect(() =>
			tenantObjectName(undefined as unknown as McpRequestContext),
		).toThrow("Missing verified tenant context");
	});

	it("tenantEnvelope throws without authInfo", () => {
		expect(() =>
			tenantEnvelope(undefined as unknown as McpRequestContext, "r"),
		).toThrow("Missing verified tenant context");
	});
});
