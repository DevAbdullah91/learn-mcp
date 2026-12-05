import type { Client } from "pg";

/**
 * Copy the 'org_demo' sample dataset into `targetOrgId` idempotently.
 * Because FORCE ROW LEVEL SECURITY applies to the table owner too, we read
 * 'org_demo' rows under app.tenant_id='org_demo' and write under targetOrgId.
 */
export async function seedOrgFromDemo(client: Client, targetOrgId: string): Promise<void> {
  if (targetOrgId === "org_demo") {
    return;
  }

  await client.query("BEGIN");
  try {
    // staging.flat_sales carries no RLS policy (it is pre-normalization
    // scratch data), so the copy needs no tenant setting.
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date,
         customer_id, customer_name, customer_email, customer_city,
         items_summary,
         product_id, product_name, product_category, catalog_price, quantity, unit_price
       )
       SELECT
         $1, order_id, order_date,
         customer_id, customer_name, customer_email, customer_city,
         items_summary,
         product_id, product_name, product_category, catalog_price, quantity, unit_price
       FROM staging.flat_sales s
       WHERE s.org_id = 'org_demo'
         AND NOT EXISTS (
           SELECT 1 FROM staging.flat_sales existing
           WHERE existing.org_id = $1 AND existing.order_id = s.order_id
         );`,
      [targetOrgId],
    );

    await client.query("SELECT set_config('app.tenant_id', 'org_demo', true);");

    const customers = (
      await client.query<{ customer_id: string; name: string; email: string; city: string }>(
        "SELECT customer_id, name, email, city FROM public.customers WHERE org_id = 'org_demo';",
      )
    ).rows;
    const categories = (
      await client.query<{ category_id: string; name: string }>(
        "SELECT category_id, name FROM public.categories WHERE org_id = 'org_demo';",
      )
    ).rows;
    const products = (
      await client.query<{ product_id: string; category_id: string; name: string; catalog_price: string; description: string | null }>(
        "SELECT product_id, category_id, name, catalog_price::text, description FROM public.products WHERE org_id = 'org_demo';",
      )
    ).rows;
    const orders = (
      await client.query<{ order_id: string; customer_id: string; order_date: string }>(
        "SELECT order_id, customer_id, order_date::text FROM public.orders WHERE org_id = 'org_demo';",
      )
    ).rows;
    const orderItems = (
      await client.query<{ order_id: string; line_no: number; product_id: string; quantity: number; unit_price: string }>(
        "SELECT order_id, line_no, product_id, quantity, unit_price::text FROM public.order_items WHERE org_id = 'org_demo';",
      )
    ).rows;

    await client.query("SELECT set_config('app.tenant_id', $1, true);", [targetOrgId]);

    for (const c of customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING;`,
        [targetOrgId, c.customer_id, c.name, c.email, c.city],
      );
    }

    for (const cat of categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING;`,
        [targetOrgId, cat.category_id, cat.name],
      );
    }

    for (const p of products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, product_id) DO UPDATE
           SET description = COALESCE(public.products.description, EXCLUDED.description);`,
        [targetOrgId, p.product_id, p.category_id, p.name, p.catalog_price, p.description],
      );
    }

    for (const o of orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, order_id) DO NOTHING;`,
        [targetOrgId, o.order_id, o.customer_id, o.order_date],
      );
    }

    for (const oi of orderItems) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING;`,
        [targetOrgId, oi.order_id, oi.line_no, oi.product_id, oi.quantity, oi.unit_price],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
