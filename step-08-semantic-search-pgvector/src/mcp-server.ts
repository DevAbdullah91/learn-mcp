import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, listUserOrganizations, type AppAuth, type AppEnv } from "./auth";
import { forTenant } from "./db";
import { getCompanySettings, updateCompanySettings } from "./settings";
import { embedTexts } from "./embeddings";
import {
  findProducts, replacePolicyDocument, searchSalesPolicy, splitNumberedRules,
} from "./retrieval";
import type { TenantContext } from "./tenant";

const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_count_by_month",
  "average_order_value",
  "customer_order_frequency",
  "low_volume_products",
  "recent_orders",
] as const;

const DESIGN_COMPARISONS = [
  "customer_cities",
  "revenue_totals",
  "multi_product_rows",
  "catalog_vs_sold_price",
] as const;

type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];
type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const BUSINESS_SQL: Record<BusinessQuestion, { title: string; sql: string }> = {
  monthly_revenue: {
    title: "Monthly Revenue (3NF)",
    sql: `
      SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders o
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1 ASC;
    `,
  },
  top_products: {
    title: "Top Products by Revenue (3NF)",
    sql: `
      SELECT p.product_id,
             p.name AS product_name,
             c.name AS category,
             SUM(oi.quantity)::int AS units_sold,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.order_items oi
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, units_sold DESC;
    `,
  },
  best_customers: {
    title: "Best Customers by Total Spend (3NF)",
    sql: `
      SELECT cu.customer_id,
             cu.name AS customer_name,
             cu.city,
             COUNT(DISTINCT o.order_id)::int AS orders_placed,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY total_spend DESC;
    `,
  },
  revenue_by_category: {
    title: "Revenue by Category (3NF)",
    sql: `
      SELECT c.name AS category,
             SUM(oi.quantity)::int AS units_sold,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.order_items oi
      INNER JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      INNER JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY c.name
      ORDER BY revenue DESC;
    `,
  },
  revenue_by_city: {
    title: "Revenue by Customer City (3NF)",
    sql: `
      SELECT cu.city,
             COUNT(DISTINCT cu.customer_id)::int AS customer_count,
             COUNT(DISTINCT o.order_id)::int AS order_count,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.customers cu
      INNER JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.city
      ORDER BY revenue DESC;
    `,
  },
  order_count_by_month: {
    title: "Order Count by Month (3NF)",
    sql: `
      SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
             COUNT(*)::int AS order_count
      FROM public.orders o
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1 ASC;
    `,
  },
  average_order_value: {
    title: "Average Order Value (3NF)",
    sql: `
      WITH order_totals AS (
        SELECT o.order_id,
               SUM(oi.quantity * oi.unit_price) AS order_total
        FROM public.orders o
        INNER JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.order_id
      )
      SELECT COUNT(*)::int AS total_orders,
             ROUND(AVG(order_total), 2)::float8 AS average_order_value,
             ROUND(SUM(order_total), 2)::float8 AS total_revenue
      FROM order_totals;
    `,
  },
  customer_order_frequency: {
    title: "Customer Order Frequency (3NF)",
    sql: `
      SELECT cu.customer_id,
             cu.name AS customer_name,
             COUNT(o.order_id)::int AS order_count,
             MIN(o.order_date)::text AS first_order,
             MAX(o.order_date)::text AS latest_order
      FROM public.customers cu
      LEFT JOIN public.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name
      ORDER BY order_count DESC, cu.name ASC;
    `,
  },
  low_volume_products: {
    title: "Lowest Volume Products (3NF)",
    sql: `
      SELECT p.product_id,
             p.name AS product_name,
             COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
             ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
      FROM public.products p
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name
      ORDER BY units_sold ASC, p.name ASC;
    `,
  },
  recent_orders: {
    title: "Most Recent Orders (3NF)",
    sql: `
      SELECT o.order_id,
             o.order_date::text AS order_date,
             cu.name AS customer_name,
             cu.city,
             ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
      FROM public.orders o
      INNER JOIN public.customers cu
        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      INNER JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, cu.name, cu.city
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT 10;
    `,
  },
};

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Create a fresh, tenant-scoped McpServer for one authenticated request.
 * Neon SQL queries are parameterized and scoped by tenant.orgId.
 * Input schemas are strict: no tool accepts a company or user ID argument.
 */
export function createAuthenticatedMcpServer(
  { databaseUrl, db, tenant, env, auth }: {
    databaseUrl: string;
    db: D1Database;
    tenant: TenantContext;
    env: AppEnv;
    auth: AppAuth;
  },
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-08",
    version: "0.1.0",
  });

  function requireAdmin(action: string) {
    return tenant.role === "admin" || tenant.role === "owner"
      ? null
      : toolError(`403 Forbidden: Only company admins can ${action}. Your current role in "${tenant.orgName}" is "${tenant.role}".`);
  }

  server.registerTool("list_my_companies", {
    title: "List My Companies",
    description: "List companies you belong to and identify the company for this connection. Reconnect to choose another company.",
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ companies: z.array(z.object({ organizationId: z.string(), name: z.string(), role: z.string(), active: z.boolean() })), howToSwitch: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const companies = (await listUserOrganizations(db, tenant.userId)).map((company) => ({ ...company, active: company.organizationId === tenant.orgId }));
    const howToSwitch = "No tool switches companies; reconnect and pick a company at sign-in.";
    return { content: [{ type: "text", text: `${companies.map((company) => `${company.name} (${company.role})${company.active ? " [active]" : ""}: ${company.organizationId}`).join("\n")}\n${howToSwitch}` }], structuredContent: { companies, howToSwitch } };
  });

  server.registerTool("get_company_settings", {
    title: "Get Company Settings",
    description: "Read currency, fiscal year start, and sales threshold for your connected company.",
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ currency: z.string(), fiscalYearStart: z.string(), salesThreshold: z.number() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const settings = await getCompanySettings(env, databaseUrl, tenant);
    return { content: [{ type: "text", text: JSON.stringify(settings) }], structuredContent: settings };
  });

  server.registerTool("update_company_settings", {
    title: "Update Company Settings",
    description: "Admin only. Update one or more settings for your connected company and clear its cache entry.",
    inputSchema: z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/).optional(), fiscalYearStart: z.string().regex(/^\d{2}-\d{2}$/).optional(), salesThreshold: z.number().min(0).optional() }),
    outputSchema: z.object({ currency: z.string(), fiscalYearStart: z.string(), salesThreshold: z.number() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (patch) => {
    const denied = requireAdmin("update company settings");
    if (denied) return denied;
    if (Object.values(patch).every((value) => value === undefined)) return toolError("Provide at least one setting to update.");
    const settings = await updateCompanySettings(env, databaseUrl, tenant, patch);
    return { content: [{ type: "text", text: `Settings updated for ${tenant.orgName}; its KV cache entry was cleared.` }], structuredContent: settings };
  });

  server.registerTool("invite_member", {
    title: "Invite Member",
    description: "Admin only. Create a pending invitation. No email is sent; the invitee signs in at /invite with a verified matching email.",
    inputSchema: z.strictObject({ email: z.email().max(320), role: z.enum(["admin", "member"]) }),
    outputSchema: z.object({ invitationId: z.string(), email: z.string(), role: z.string(), expiresAt: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ email, role }) => {
    const denied = requireAdmin("invite members");
    if (denied) return denied;
    const adapter = (await auth.$context).adapter;
    const normalizedEmail = email.trim().toLowerCase();
    const user = await adapter.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: normalizedEmail, mode: "insensitive" }] });
    if (user) {
      const member = await adapter.findOne({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }, { field: "userId", value: user.id }] });
      if (member) return toolError("409 Conflict: This user is already a company member.");
    }
    const pending = await adapter.findMany<{ expiresAt: Date }>({ model: "invitation", where: [{ field: "organizationId", value: tenant.orgId }, { field: "email", value: normalizedEmail, mode: "insensitive" }, { field: "status", value: "pending" }] });
    if (pending.some((invitation) => new Date(invitation.expiresAt).getTime() > Date.now())) return toolError("409 Conflict: A live invitation already exists for this email.");
    const invitationId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await adapter.create({ model: "invitation", data: { id: invitationId, organizationId: tenant.orgId, email: normalizedEmail, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: tenant.userId }, forceAllowId: true });
    const result = { invitationId, email: normalizedEmail, role, expiresAt: expiresAt.toISOString() };
    return { content: [{ type: "text", text: `Invitation created for ${normalizedEmail}. Ask them to sign in at /invite. No email was sent.` }], structuredContent: result };
  });

  server.registerTool("remove_member", {
    title: "Remove Member",
    description: "Admin only. Remove a member by email from your connected company. Refuses to remove its last admin.",
    inputSchema: z.strictObject({ email: z.email().max(320) }),
    outputSchema: z.object({ removedEmail: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ email }) => {
    const denied = requireAdmin("remove members");
    if (denied) return denied;
    const adapter = (await auth.$context).adapter;
    const normalizedEmail = email.trim().toLowerCase();
    const user = await adapter.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: normalizedEmail, mode: "insensitive" }] });
    const member = user ? await adapter.findOne<{ id: string; role: string }>({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }, { field: "userId", value: user.id }] }) : null;
    if (!member) return toolError("404 Not Found: User is not a member of this company.");
    if (member.role === "admin") {
      const admins = await adapter.findMany({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }, { field: "role", value: "admin" }] });
      if (admins.length <= 1) return toolError("409 Conflict: Cannot remove the last company admin.");
    }
    await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }, { field: "organizationId", value: tenant.orgId }] });
    return { content: [{ type: "text", text: `Removed ${normalizedEmail} from ${tenant.orgName}.` }], structuredContent: { removedEmail: normalizedEmail } };
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect the Neon Postgres database design: returns table names, columns, data types, primary keys, and foreign keys for both the normalized 3NF tables (public) and the unnormalized staging spreadsheet (staging.flat_sales). Returns structure only (no sample rows).",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
              }),
            ),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({
                constraint: z.string(),
                columns: z.array(z.string()),
                referencesTable: z.string(),
              }),
            ),
          }),
        ),
      }),
      annotations: {
        title: "Describe Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tables = await forTenant(databaseUrl, tenant.orgId, async (client) => {
        const colRes = await client.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
          data_type: string;
          is_nullable: string;
        }>(`
          SELECT table_schema, table_name, column_name, data_type, is_nullable
          FROM information_schema.columns
          WHERE table_schema IN ('public', 'staging')
            AND table_name <> 'schema_migrations'
          ORDER BY table_schema, table_name, ordinal_position;
        `);

        const pkRes = await client.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
        }>(`
          SELECT tc.table_schema, tc.table_name, kcu.column_name
          FROM information_schema.table_constraints tc
          INNER JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name
           AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'PRIMARY KEY'
            AND tc.table_schema IN ('public', 'staging')
            AND tc.table_name <> 'schema_migrations'
          ORDER BY tc.table_schema, tc.table_name, kcu.ordinal_position;
        `);

        const fkRes = await client.query<{
          table_schema: string;
          table_name: string;
          constraint_name: string;
          column_name: string;
          foreign_table: string;
        }>(`
          SELECT tc.table_schema,
                 tc.table_name,
                 tc.constraint_name,
                 kcu.column_name,
                 ccu.table_schema || '.' || ccu.table_name AS foreign_table
          FROM information_schema.table_constraints tc
          INNER JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name
           AND tc.table_schema = kcu.table_schema
          INNER JOIN information_schema.constraint_column_usage ccu
            ON ccu.constraint_name = tc.constraint_name
           AND ccu.table_schema = tc.table_schema
          WHERE tc.constraint_type = 'FOREIGN KEY'
            AND tc.table_schema IN ('public', 'staging')
          ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position;
        `);

        const tableMap = new Map<
          string,
          {
            schema: string;
            table: string;
            columns: Array<{ name: string; type: string; nullable: boolean }>;
            primaryKey: string[];
            foreignKeys: Array<{
              constraint: string;
              columns: string[];
              referencesTable: string;
            }>;
          }
        >();

        for (const row of colRes.rows) {
          const key = `${row.table_schema}.${row.table_name}`;
          if (!tableMap.has(key)) {
            tableMap.set(key, {
              schema: row.table_schema,
              table: row.table_name,
              columns: [],
              primaryKey: [],
              foreignKeys: [],
            });
          }
          tableMap.get(key)!.columns.push({
            name: row.column_name,
            type: row.data_type,
            nullable: row.is_nullable === "YES",
          });
        }

        for (const row of pkRes.rows) {
          const entry = tableMap.get(`${row.table_schema}.${row.table_name}`);
          if (entry) entry.primaryKey.push(row.column_name);
        }

        const fkGroup = new Map<string, { constraint: string; columns: string[]; referencesTable: string; tableKey: string }>();
        for (const row of fkRes.rows) {
          const tKey = `${row.table_schema}.${row.table_name}`;
          const fKey = `${tKey}:${row.constraint_name}`;
          if (!fkGroup.has(fKey)) {
            fkGroup.set(fKey, {
              tableKey: tKey,
              constraint: row.constraint_name,
              columns: [],
              referencesTable: row.foreign_table,
            });
          }
          const g = fkGroup.get(fKey)!;
          if (!g.columns.includes(row.column_name)) {
            g.columns.push(row.column_name);
          }
        }
        for (const g of fkGroup.values()) {
          tableMap.get(g.tableKey)?.foreignKeys.push({
            constraint: g.constraint,
            columns: g.columns,
            referencesTable: g.referencesTable,
          });
        }

        return [...tableMap.values()];
      });

      const summary = tables
        .map((t) => {
          const cols = t.columns
            .map((c) => `${c.name}: ${c.type}${c.nullable ? "" : " NOT NULL"}`)
            .join(", ");
          const fks =
            t.foreignKeys.length === 0
              ? "none"
              : t.foreignKeys
                  .map((fk) => `(${fk.columns.join(", ")}) -> ${fk.referencesTable}`)
                  .join("; ");
          return `- ${t.schema}.${t.table}\n  PK: (${t.primaryKey.join(", ") || "none"})\n  FKs: ${fks}\n  Columns: ${cols}`;
        })
        .join("\n");

      return {
        content: [{ type: "text", text: `Sales database schema:\n${summary}` }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Run one of ten fixed, parameterized read-only SQL queries against the normalized 3NF sales tables scoped to your signed-in company. Never accepts arbitrary SQL.",
      inputSchema: z.strictObject({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named business question: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, order_count_by_month, average_order_value, customer_order_frequency, low_volume_products, or recent_orders.",
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        question: z.enum(BUSINESS_QUESTIONS),
        title: z.string(),
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        title: "Answer Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const spec = BUSINESS_SQL[question];
      const rows = await forTenant(databaseUrl, tenant.orgId, async (client) => {
        const res = await client.query<Record<string, unknown>>(spec.sql, [tenant.orgId]);
        return res.rows;
      });

      const text =
        rows.length === 0
          ? `No sales data found for company "${tenant.orgName}" (${tenant.orgId}). Seed this company first with: npm run db:seed -- ${tenant.orgId}`
          : `${spec.title} for ${tenant.orgName} (${rows.length} row(s)):\n${JSON.stringify(rows, null, 2)}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          companyId: tenant.orgId,
          question,
          title: spec.title,
          rowCount: rows.length,
          rows,
        },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs. 3NF Designs",
      description:
        "Compare query results from the unnormalized staging.flat_sales spreadsheet against the normalized 3NF tables for your signed-in company to surface update, 1NF, and price-history anomalies.",
      inputSchema: z.strictObject({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe(
            "Which anomaly comparison to run: customer_cities, revenue_totals, multi_product_rows, or catalog_vs_sold_price.",
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        comparison: z.enum(DESIGN_COMPARISONS),
        flatResults: z.array(z.record(z.string(), z.unknown())),
        normalizedResults: z.array(z.record(z.string(), z.unknown())),
        explanation: z.string(),
      }),
      annotations: {
        title: "Compare Flat vs. 3NF Designs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      const result = await forTenant(databaseUrl, tenant.orgId, async (client) => {
        if (comparison === "customer_cities") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT customer_id, customer_name, customer_city, COUNT(*)::int AS row_count
             FROM staging.flat_sales
             WHERE org_id = $1
             GROUP BY customer_id, customer_name, customer_city
             ORDER BY customer_id, customer_city;`,
            [tenant.orgId],
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT customer_id, name AS customer_name, city AS customer_city
             FROM public.customers
             WHERE org_id = $1
             ORDER BY customer_id;`,
            [tenant.orgId],
          );
          return {
            flatResults: flat.rows,
            normalizedResults: norm.rows,
            explanation:
              "Update anomaly: in staging.flat_sales, customer_city is repeated on every order line, so Karachi Foods drifted into both 'Karachi' and 'Karachi South'. In 3NF (public.customers), each customer's city is stored once.",
          };
        }

        if (comparison === "revenue_totals") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT COUNT(*)::int AS row_count,
                    ROUND(COALESCE(SUM(quantity * unit_price), 0), 2)::float8 AS flat_revenue
             FROM staging.flat_sales
             WHERE org_id = $1;`,
            [tenant.orgId],
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT COUNT(*)::int AS item_count,
                    ROUND(COALESCE(SUM(quantity * unit_price), 0), 2)::float8 AS normalized_revenue
             FROM public.order_items
             WHERE org_id = $1;`,
            [tenant.orgId],
          );
          return {
            flatResults: flat.rows,
            normalizedResults: norm.rows,
            explanation:
              "1NF anomaly: staging.flat_sales packed a second product into the text column `items_summary` on ORD-1001 and ORD-1007 without its own numeric row, so summing staging.flat_sales undercounts total revenue compared to 3NF public.order_items.",
          };
        }

        if (comparison === "multi_product_rows") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT order_id, items_summary
             FROM staging.flat_sales
             WHERE org_id = $1 AND items_summary LIKE '%,%'
             ORDER BY order_id;`,
            [tenant.orgId],
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT oi.order_id, oi.line_no, p.name AS product_name, oi.quantity, oi.unit_price::float8
             FROM public.order_items oi
             INNER JOIN public.products p
               ON p.org_id = oi.org_id AND p.product_id = oi.product_id
             WHERE oi.org_id = $1
               AND oi.order_id IN (
                 SELECT order_id FROM public.order_items WHERE org_id = $1 GROUP BY order_id HAVING COUNT(*) > 1
               )
             ORDER BY oi.order_id, oi.line_no;`,
            [tenant.orgId],
          );
          return {
            flatResults: flat.rows,
            normalizedResults: norm.rows,
            explanation:
              "1NF violation: staging.flat_sales stored multiple products in a single comma-separated `items_summary` cell. Normalizing to 1NF/3NF gives each product its own atomic row in public.order_items.",
          };
        }

        const flat = await client.query<Record<string, unknown>>(
          `SELECT order_id, product_id, product_name, catalog_price::float8, unit_price::float8
           FROM staging.flat_sales
           WHERE org_id = $1 AND catalog_price <> unit_price
           ORDER BY order_id;`,
          [tenant.orgId],
        );
        const norm = await client.query<Record<string, unknown>>(
          `SELECT oi.order_id, p.product_id, p.name AS product_name,
                  p.catalog_price::float8 AS current_catalog_price,
                  oi.unit_price::float8 AS historical_unit_price
           FROM public.order_items oi
           INNER JOIN public.products p
             ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE oi.org_id = $1 AND p.catalog_price <> oi.unit_price
           ORDER BY oi.order_id;`,
          [tenant.orgId],
        );
        return {
          flatResults: flat.rows,
          normalizedResults: norm.rows,
          explanation:
            "Intentional copy on purpose: `unit_price` is kept on public.order_items (even though it looks like a 3NF copy) so historical invoices stay accurate when `products.catalog_price` changes.",
        };
      });

      const emptyNote =
        result.normalizedResults.length === 0 && result.flatResults.length === 0
          ? `\n\nNote: No rows found for company "${tenant.orgName}" (${tenant.orgId}). Run: npm run db:seed -- ${tenant.orgId}`
          : "";

      return {
        content: [
          {
            type: "text",
            text: `${result.explanation}${emptyNote}\n\nFlat (staging.flat_sales):\n${JSON.stringify(result.flatResults, null, 2)}\n\nNormalized (3NF):\n${JSON.stringify(result.normalizedResults, null, 2)}`,
          },
        ],
        structuredContent: {
          companyId: tenant.orgId,
          comparison,
          ...result,
        },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List all staff members and their roles in your signed-in company. Admin-only: returns a 403-style authorization error if your current company role is 'member'.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        members: z.array(CompanyMemberSchema),
      }),
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return toolError(
          `403 Forbidden: Only company admins can list company members. Your current role in "${tenant.orgName}" is "${tenant.role}".`,
        );
      }

      const members = await listCompanyMembers(db, tenant.orgId);

      return {
        content: [
          {
            type: "text",
            text: `Members of ${tenant.orgName} (${members.length}):\n${members
              .map((m) => `- ${m.name} <${m.email}> (${m.role})`)
              .join("\n")}`,
          },
        ],
        structuredContent: {
          companyId: tenant.orgId,
          companyName: tenant.orgName,
          members,
        },
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "Page through your signed-in company's orders, newest first, with optional filters (date range, customer, product). Returns one small page plus a cursor for the next page. Use get_sales_summary when you need totals instead of raw rows.",
      inputSchema: z.strictObject({
        cursor: z
          .string()
          .max(128)
          .optional()
          .describe("Opaque cursor from the previous page's nextCursor; omit for the first page."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Page size in orders (default 20, max 100)."),
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("Include orders on or after this date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("Include orders on or before this date (YYYY-MM-DD)."),
        customerId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Only orders placed by this customer_id."),
        productId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Only orders containing this product_id."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        orders: z.array(
          z.object({
            order_id: z.string(),
            order_date: z.string(),
            customer_id: z.string(),
            customer_name: z.string(),
            city: z.string(),
            item_count: z.number().int(),
            order_total: z.number(),
          }),
        ),
        nextCursor: z.string().nullable(),
        hasMore: z.boolean(),
      }),
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ cursor, limit, dateFrom, dateTo, customerId, productId }) => {
      const pageSize = limit ?? 20;

      let cursorDate: string | null = null;
      let cursorId: string | null = null;
      if (cursor) {
        const sep = cursor.indexOf("|");
        cursorDate = sep > 0 ? cursor.slice(0, sep) : null;
        cursorId = sep > 0 ? cursor.slice(sep + 1) : null;
        if (!cursorDate || !cursorId || !/^\d{4}-\d{2}-\d{2}$/.test(cursorDate)) {
          return toolError("Invalid cursor. Omit cursor to start from the first page.");
        }
      }

      const orders = await forTenant(databaseUrl, tenant.orgId, async (client) => {
        const params: unknown[] = [tenant.orgId];
        const filters: string[] = [];
        if (dateFrom) {
          params.push(dateFrom);
          filters.push(`o.order_date >= $${params.length}`);
        }
        if (dateTo) {
          params.push(dateTo);
          filters.push(`o.order_date <= $${params.length}`);
        }
        if (customerId) {
          params.push(customerId);
          filters.push(`o.customer_id = $${params.length}`);
        }
        if (productId) {
          params.push(productId);
          filters.push(
            `EXISTS (SELECT 1 FROM public.order_items pf WHERE pf.org_id = o.org_id AND pf.order_id = o.order_id AND pf.product_id = $${params.length})`,
          );
        }
        if (cursorDate && cursorId) {
          params.push(cursorDate, cursorId);
          filters.push(
            `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length}::text)`,
          );
        }
        params.push(pageSize + 1);

        const res = await client.query<{
          order_id: string;
          order_date: string;
          customer_id: string;
          customer_name: string;
          city: string;
          item_count: number;
          order_total: number;
        }>(
          `SELECT o.order_id,
                  o.order_date::text AS order_date,
                  o.customer_id,
                  cu.name AS customer_name,
                  cu.city,
                  COUNT(oi.line_no)::int AS item_count,
                  ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
           FROM public.orders o
           INNER JOIN public.customers cu
             ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           LEFT JOIN public.order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
             ${filters.map((f) => `AND ${f}`).join("\n             ")}
           GROUP BY o.order_id, o.order_date, o.customer_id, cu.name, cu.city
           ORDER BY o.order_date DESC, o.order_id DESC
           LIMIT $${params.length};`,
          params,
        );
        return res.rows;
      });

      const hasMore = orders.length > pageSize;
      const page = hasMore ? orders.slice(0, pageSize) : orders;
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? `${last.order_date}|${last.order_id}` : null;

      return {
        content: [
          {
            type: "text",
            text:
              page.length === 0
                ? `No orders found for company "${tenant.orgName}"${cursor ? " on this page" : ""}.`
                : `Page of ${page.length} order(s) for ${tenant.orgName}${hasMore ? " (more available â€” pass nextCursor)" : ""}:\n${page
                    .map(
                      (o) =>
                        `- ${o.order_id} ${o.order_date} Â· ${o.customer_name} (${o.city}) Â· ${o.item_count} item(s) Â· ${o.order_total}`,
                    )
                    .join("\n")}`,
          },
        ],
        structuredContent: {
          companyId: tenant.orgId,
          orders: page,
          nextCursor,
          hasMore,
        },
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Aggregated sales totals for your signed-in company grouped by month, product, or customer, with optional date filters. Returns small summary rows, not raw orders â€” prefer this over paging when the question is about totals.",
      inputSchema: z.strictObject({
        groupBy: z
          .enum(["month", "product", "customer"])
          .describe("How to aggregate: by month, by product, or by customer."),
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("Include orders on or after this date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("Include orders on or before this date (YYYY-MM-DD)."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        groupBy: z.enum(["month", "product", "customer"]),
        rows: z.array(z.record(z.string(), z.unknown())),
        totalRevenue: z.number(),
        rowCount: z.number().int(),
      }),
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, dateFrom, dateTo }) => {
      const rows = await forTenant(databaseUrl, tenant.orgId, async (client) => {
        const params: unknown[] = [tenant.orgId];
        const dateFilters: string[] = [];
        if (dateFrom) {
          params.push(dateFrom);
          dateFilters.push(`AND o.order_date >= $${params.length}`);
        }
        if (dateTo) {
          params.push(dateTo);
          dateFilters.push(`AND o.order_date <= $${params.length}`);
        }
        const dateSql = dateFilters.join("\n             ");

        let sql: string;
        if (groupBy === "month") {
          sql = `
            SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                   COUNT(DISTINCT o.order_id)::int AS order_count,
                   ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
            FROM public.orders o
            INNER JOIN public.order_items oi
              ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1
             ${dateSql}
            GROUP BY 1
            ORDER BY 1 ASC;`;
        } else if (groupBy === "product") {
          sql = `
            SELECT p.product_id,
                   p.name AS product_name,
                   SUM(oi.quantity)::int AS units_sold,
                   ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
            FROM public.order_items oi
            INNER JOIN public.orders o
              ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            INNER JOIN public.products p
              ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE oi.org_id = $1
             ${dateSql}
            GROUP BY p.product_id, p.name
            ORDER BY revenue DESC, units_sold DESC;`;
        } else {
          sql = `
            SELECT cu.customer_id,
                   cu.name AS customer_name,
                   COUNT(DISTINCT o.order_id)::int AS order_count,
                   ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
            FROM public.customers cu
            INNER JOIN public.orders o
              ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
            INNER JOIN public.order_items oi
              ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE cu.org_id = $1
             ${dateSql}
            GROUP BY cu.customer_id, cu.name
            ORDER BY revenue DESC, cu.name ASC;`;
        }

        const res = await client.query<Record<string, unknown>>(sql, params);
        return res.rows;
      });

      const totalRevenue = rows.reduce((sum, r) => sum + Number(r.revenue ?? 0), 0);

      return {
        content: [
          {
            type: "text",
            text:
              rows.length === 0
                ? `No sales data for company "${tenant.orgName}" in that range. Seed with: npm run db:seed -- ${tenant.orgId}`
                : `Sales summary by ${groupBy} for ${tenant.orgName} (total revenue ${totalRevenue.toFixed(2)}):\n${JSON.stringify(rows, null, 2)}`,
          },
        ],
        structuredContent: {
          companyId: tenant.orgId,
          groupBy,
          rows,
          totalRevenue: Number(totalRevenue.toFixed(2)),
          rowCount: rows.length,
        },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Order",
      description:
        "Record a new order for your signed-in company: validates the customer and products, then inserts the order header and its lines in one transaction, copying each product's current catalog price into the line's unit_price. Ask the user to confirm details before calling.",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .min(1)
          .max(64)
          .describe("customer_id of the buyer in your company (for example CUST-01)."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional()
          .describe("Order date in YYYY-MM-DD (defaults to today, UTC)."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .min(1)
                .max(64)
                .describe("product_id from your company's catalog."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(1000)
                .describe("Units to sell (1 to 1000)."),
            }),
          )
          .min(1)
          .max(50)
          .describe("One to fifty order lines; each product may appear only once."),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        orderId: z.string(),
        orderDate: z.string(),
        customerId: z.string(),
        lines: z.array(
          z.object({
            productId: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
          }),
        ),
        total: z.number(),
      }),
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, items }) => {
      const seen = new Set<string>();
      for (const item of items) {
        if (seen.has(item.productId)) {
          return toolError(
            `Validation failed: product "${item.productId}" appears more than once. Combine the quantities into a single line.`,
          );
        }
        seen.add(item.productId);
      }

      const date = orderDate ?? new Date().toISOString().slice(0, 10);
      const orderId = `ORD-${Date.now().toString(36).toUpperCase()}${Math.random()
        .toString(36)
        .slice(2, 6)
        .toUpperCase()}`;

      try {
        const result = await forTenant(databaseUrl, tenant.orgId, async (client) => {
          // Missing row and another company's row must be indistinguishable:
          // org_id is in the WHERE clause (and RLS repeats the check), so both
          // cases return zero rows and the same error below.
          const customer = await client.query<{ customer_id: string }>(
            "SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2;",
            [tenant.orgId, customerId],
          );
          if (customer.rows.length === 0) {
            throw new Error(
              `Customer "${customerId}" was not found in your company. Check the customer_id and try again.`,
            );
          }

          const productIds = items.map((i) => i.productId);
          const products = await client.query<{ product_id: string; price: number }>(
            "SELECT product_id, catalog_price::float8 AS price FROM public.products WHERE org_id = $1 AND product_id = ANY($2::text[]);",
            [tenant.orgId, productIds],
          );
          const priceByProduct = new Map(products.rows.map((p) => [p.product_id, p.price]));
          const missing = productIds.filter((id) => !priceByProduct.has(id));
          if (missing.length > 0) {
            throw new Error(
              `Product(s) not found in your company: ${missing.join(", ")}. Check the product_ids and try again.`,
            );
          }

          await client.query(
            "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4);",
            [tenant.orgId, orderId, customerId, date],
          );

          const lines: Array<{ productId: string; quantity: number; unitPrice: number }> = [];
          for (let i = 0; i < items.length; i++) {
            const item = items[i]!;
            const unitPrice = priceByProduct.get(item.productId)!;
            await client.query(
              "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6);",
              [tenant.orgId, orderId, i + 1, item.productId, item.quantity, unitPrice],
            );
            lines.push({ productId: item.productId, quantity: item.quantity, unitPrice });
          }

          const total = lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0);
          return { lines, total: Number(total.toFixed(2)) };
        });

        return {
          content: [
            {
              type: "text",
              text: `Created order ${orderId} on ${date} for ${customerId}: ${result.lines
                .map((l) => `${l.quantity} x ${l.productId} @ ${l.unitPrice}`)
                .join(", ")} â€” total ${result.total}.`,
            },
          ],
          structuredContent: {
            companyId: tenant.orgId,
            orderId,
            orderDate: date,
            customerId,
            lines: result.lines,
            total: result.total,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (
          message.includes("was not found in your company") ||
          message.includes("not found in your company")
        ) {
          return toolError(message);
        }
        return toolError(`Could not create the order: ${message}`);
      }
    },
  );

  server.registerTool("search_sales_policy", {
    title: "Search Sales Policy",
    description: "Search only your connected company's policy rules by meaning. Cite each returned document and line. If abstained is true, say the policies do not cover the question; never invent a rule.",
    inputSchema: z.strictObject({ question: z.string().trim().min(5).max(500) }),
    outputSchema: z.object({
      abstained: z.boolean(), message: z.string(),
      passages: z.array(z.object({ documentId: z.string(), document: z.string(), line: z.number().int(), content: z.string(), similarity: z.number() })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ question }) => {
    try {
      const result = await searchSalesPolicy(env, databaseUrl, tenant, question);
      return {
        content: [{ type: "text", text: result.abstained ? result.message : `${result.message}\n${result.passages.map((passage) => `${passage.document}:${passage.line} (${passage.similarity.toFixed(3)}): ${passage.content}`).join("\n")}` }],
        structuredContent: result,
      };
    } catch {
      return toolError("Policy search is temporarily unavailable. Please try again later.");
    }
  });

  server.registerTool("find_products", {
    title: "Find Products by Meaning",
    description: "Find products in your connected company's catalog by meaning or exact product code. Use the returned product IDs and descriptions; do not invent products.",
    inputSchema: z.strictObject({ description: z.string().trim().min(3).max(500) }),
    outputSchema: z.object({
      message: z.string(),
      matches: z.array(z.object({ productId: z.string(), name: z.string(), description: z.string(), similarity: z.number() })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ description }) => {
    try {
      const result = await findProducts(env, databaseUrl, tenant, description);
      return { content: [{ type: "text", text: `${result.message}\n${result.matches.map((match) => `${match.productId} ${match.name}: ${match.description}`).join("\n")}` }], structuredContent: result };
    } catch {
      return toolError("Product search is temporarily unavailable. Please try again later.");
    }
  });

  server.registerTool("add_policy_document", {
    title: "Add Policy Document",
    description: "Admin only: replace one company policy document with numbered rules. Each nonblank line must start with a number and period. Replaces its old passages atomically; confirm the document with the user first.",
    inputSchema: z.strictObject({
      documentId: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
      name: z.string().trim().min(3).max(120),
      content: z.string().min(5).max(12000),
    }),
    outputSchema: z.object({ documentId: z.string(), name: z.string(), passageCount: z.number().int() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ documentId, name, content }) => {
    const denied = requireAdmin("add policy documents");
    if (denied) return denied;
    let rules: ReturnType<typeof splitNumberedRules>;
    try {
      rules = splitNumberedRules(content);
    } catch (error) {
      return toolError(error instanceof Error ? error.message : "Invalid policy document.");
    }
    try {
      const embeddings = await embedTexts(env, rules.map((rule) => rule.content));
      await replacePolicyDocument(databaseUrl, tenant.orgId, documentId, name, rules, embeddings);
    } catch {
      return toolError("Could not save the policy document. Nothing was replaced; please try again later.");
    }
    const result = { documentId, name, passageCount: rules.length };
    return { content: [{ type: "text", text: `Saved ${rules.length} numbered rules in ${name} for ${tenant.orgName}.` }], structuredContent: result };
  });

  return server;
}
