import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type CallerIdentity } from "./auth";
import { withPgClient } from "./db";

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
 * Create a fresh, caller-scoped McpServer for one authenticated request.
 * All Neon SQL queries are fixed, parameterized, read-only, and scoped by caller.orgId.
 */
export function createAuthenticatedMcpServer(
  databaseUrl: string,
  db: D1Database,
  caller: CallerIdentity,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect the Neon Postgres database design: returns table names, columns, data types, primary keys, and foreign keys for both the normalized 3NF tables (public) and the unnormalized staging spreadsheet (staging.flat_sales). Returns structure only (no sample rows).",
      inputSchema: z.object({}),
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
      const tables = await withPgClient(databaseUrl, async (client) => {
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
      inputSchema: z.object({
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
      const rows = await withPgClient(databaseUrl, async (client) => {
        const res = await client.query<Record<string, unknown>>(spec.sql, [caller.orgId]);
        return res.rows;
      });

      const text =
        rows.length === 0
          ? `No sales data found for company "${caller.orgName}" (${caller.orgId}). Seed this company first with: npm run db:seed -- ${caller.orgId}`
          : `${spec.title} for ${caller.orgName} (${rows.length} row(s)):\n${JSON.stringify(rows, null, 2)}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          companyId: caller.orgId,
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
      inputSchema: z.object({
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
      const result = await withPgClient(databaseUrl, async (client) => {
        if (comparison === "customer_cities") {
          const flat = await client.query<Record<string, unknown>>(
            `SELECT customer_id, customer_name, customer_city, COUNT(*)::int AS row_count
             FROM staging.flat_sales
             WHERE org_id = $1
             GROUP BY customer_id, customer_name, customer_city
             ORDER BY customer_id, customer_city;`,
            [caller.orgId],
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT customer_id, name AS customer_name, city AS customer_city
             FROM public.customers
             WHERE org_id = $1
             ORDER BY customer_id;`,
            [caller.orgId],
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
            [caller.orgId],
          );
          const norm = await client.query<Record<string, unknown>>(
            `SELECT COUNT(*)::int AS item_count,
                    ROUND(COALESCE(SUM(quantity * unit_price), 0), 2)::float8 AS normalized_revenue
             FROM public.order_items
             WHERE org_id = $1;`,
            [caller.orgId],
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
            [caller.orgId],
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
            [caller.orgId],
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
          [caller.orgId],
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
          [caller.orgId],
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
          ? `\n\nNote: No rows found for company "${caller.orgName}" (${caller.orgId}). Run: npm run db:seed -- ${caller.orgId}`
          : "";

      return {
        content: [
          {
            type: "text",
            text: `${result.explanation}${emptyNote}\n\nFlat (staging.flat_sales):\n${JSON.stringify(result.flatResults, null, 2)}\n\nNormalized (3NF):\n${JSON.stringify(result.normalizedResults, null, 2)}`,
          },
        ],
        structuredContent: {
          companyId: caller.orgId,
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
      inputSchema: z.object({}),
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
      if (caller.role !== "admin" && caller.role !== "owner") {
        return toolError(
          `403 Forbidden: Only company admins can list company members. Your current role in "${caller.orgName}" is "${caller.role}".`,
        );
      }

      const members = await listCompanyMembers(db, caller.orgId);

      return {
        content: [
          {
            type: "text",
            text: `Members of ${caller.orgName} (${members.length}):\n${members
              .map((m) => `- ${m.name} <${m.email}> (${m.role})`)
              .join("\n")}`,
          },
        ],
        structuredContent: {
          companyId: caller.orgId,
          companyName: caller.orgName,
          members,
        },
      };
    },
  );

  return server;
}
