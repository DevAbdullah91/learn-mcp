import type { Client } from "pg";

/**
 * Copy the 'org_demo' sample dataset (both staging.flat_sales and the 3NF
 * tables) into `targetOrgId` idempotently so a signed-in user's company sees
 * realistic sales history while staying strictly isolated by org_id.
 */
export async function seedOrgFromDemo(client: Client, targetOrgId: string): Promise<void> {
  if (targetOrgId === "org_demo") {
    return;
  }

  await client.query("BEGIN");
  try {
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

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, customer_id) DO NOTHING;`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       SELECT $1, category_id, name
       FROM public.categories
       WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, category_id) DO NOTHING;`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       SELECT $1, product_id, category_id, name, catalog_price
       FROM public.products
       WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, product_id) DO NOTHING;`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
       SELECT $1, order_id, customer_id, order_date
       FROM public.orders
       WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, order_id) DO NOTHING;`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price
       FROM public.order_items
       WHERE org_id = 'org_demo'
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING;`,
      [targetOrgId],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
