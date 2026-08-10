/**
 * The whitelist. This is the entire surface the analyst agent can reach.
 *
 * The agent cannot write SQL, cannot pick tables, and cannot do arithmetic. It
 * picks a query by name, passes validated parameters, and reads back what the
 * database returned. Every result carries the range it covered and how fresh
 * the data is, so an answer can always be checked rather than trusted.
 *
 * Adding a query here is a deliberate act. That is the point: the set of
 * questions the system can answer is reviewable in one file.
 */

import { readClient } from './supabase.js';
import { RANGE_NAMES, explicitRange, resolveRange } from './dates.js';
import { reportConfig } from './config.js';

/** PostgREST caps a response at 1000 rows by default. Never truncate silently. */
const PAGE = 1000;

async function selectAll(builderFactory) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await builderFactory().range(offset, offset + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

/** Sum money in integer cents; floats drift once you add enough of them. */
function sumMoney(rows, field) {
  const cents = rows.reduce((total, row) => total + Math.round(Number(row[field] ?? 0) * 100), 0);
  return cents / 100;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Last successful sync, so every answer can state its own freshness. */
async function freshness() {
  const { data, error } = await readClient().from('data_freshness').select('*').single();
  if (error) return { last_successful_sync_at: null, note: `freshness unavailable: ${error.message}` };
  return data;
}

// ---------------------------------------------------------------- registry --

export const QUERIES = {
  data_freshness: {
    description: 'When the database was last synced from Shopify, and how much data it holds.',
    answers: ['is this data current?', 'when was the last sync?', 'how many products do we have?'],
    params: {},
    async run() {
      return { rows: [await freshness()] };
    },
  },

  orders_count: {
    description: 'How many orders were placed in a date range. Excludes test and cancelled orders.',
    answers: ['how many orders this week?', 'how many orders today?', 'orders last month?'],
    params: { range: 'required' },
    async run({ range }) {
      const rows = await selectAll(() =>
        readClient()
          .from('reportable_orders')
          .select('shopify_id')
          .gte('created_at', range.from)
          .lt('created_at', range.to)
      );
      return { rows: [{ order_count: rows.length }] };
    },
  },

  revenue: {
    description:
      'Total revenue in a date range: sum of order totals in shop currency. Excludes test and cancelled orders. Does NOT subtract refunds.',
    answers: ['how much did we make this week?', 'revenue today?', 'average order value?'],
    params: { range: 'required' },
    async run({ range }) {
      const rows = await selectAll(() =>
        readClient()
          .from('reportable_orders')
          .select('total_price,subtotal_price,total_tax,total_shipping,total_discounts')
          .gte('created_at', range.from)
          .lt('created_at', range.to)
      );

      const total = sumMoney(rows, 'total_price');
      return {
        rows: [
          {
            order_count: rows.length,
            total_revenue: total,
            average_order_value: rows.length ? round2(total / rows.length) : null,
            subtotal: sumMoney(rows, 'subtotal_price'),
            tax: sumMoney(rows, 'total_tax'),
            shipping: sumMoney(rows, 'total_shipping'),
            discounts: sumMoney(rows, 'total_discounts'),
            currency: reportConfig().currency,
            excludes: 'test orders, cancelled orders',
            caveat: 'Refunds are not subtracted. This is gross revenue.',
          },
        ],
      };
    },
  },

  orders_list: {
    description: 'The individual orders in a date range, newest first.',
    answers: ['which orders came in today?', 'show me this week’s orders', 'what was the biggest order?'],
    params: { range: 'required', limit: 'optional' },
    async run({ range, limit = 50 }) {
      const { data, error } = await readClient()
        .from('reportable_orders')
        .select('name,created_at,total_price,currency,financial_status,fulfillment_status,customer_shopify_id')
        .gte('created_at', range.from)
        .lt('created_at', range.to)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return { rows: data };
    },
  },

  orders_by_day: {
    description: 'Orders and revenue broken down by local calendar day within a range.',
    answers: ['which day was busiest?', 'orders per day this week', 'daily revenue trend'],
    params: { range: 'required' },
    async run({ range }) {
      const rows = await selectAll(() =>
        readClient()
          .from('reportable_orders')
          .select('created_at,total_price')
          .gte('created_at', range.from)
          .lt('created_at', range.to)
      );

      const { timezone } = reportConfig();
      const byDay = new Map();
      for (const row of rows) {
        // Group by LOCAL day, not UTC day — see src/dates.js.
        const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date(row.created_at));
        const bucket = byDay.get(day) ?? { local_date: day, order_count: 0, revenue_cents: 0 };
        bucket.order_count += 1;
        bucket.revenue_cents += Math.round(Number(row.total_price ?? 0) * 100);
        byDay.set(day, bucket);
      }

      return {
        rows: [...byDay.values()]
          .map(({ revenue_cents, ...rest }) => ({ ...rest, revenue: revenue_cents / 100 }))
          .sort((a, b) => a.local_date.localeCompare(b.local_date)),
      };
    },
  },

  new_products: {
    description: 'Products created in Shopify within a date range.',
    answers: ['what products did we add this week?', 'any new products today?'],
    params: { range: 'required', limit: 'optional' },
    async run({ range, limit = 100 }) {
      const { data, error } = await readClient()
        .from('products')
        .select('title,handle,status,vendor,product_type,total_inventory,created_at')
        .gte('created_at', range.from)
        .lt('created_at', range.to)
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return { rows: data };
    },
  },

  top_products: {
    description: 'Best-selling products in a date range, by units sold and revenue.',
    answers: ['what sold best this week?', 'top products', 'which product made the most money?'],
    params: { range: 'required', limit: 'optional' },
    async run({ range, limit = 10 }) {
      const orders = await selectAll(() =>
        readClient()
          .from('reportable_orders')
          .select('shopify_id')
          .gte('created_at', range.from)
          .lt('created_at', range.to)
      );
      if (orders.length === 0) return { rows: [] };

      const orderIds = new Set(orders.map((o) => o.shopify_id));
      const items = await selectAll(() =>
        readClient()
          .from('order_line_items')
          .select('order_shopify_id,product_shopify_id,title,quantity,unit_price,total_discount')
      );

      const byProduct = new Map();
      for (const item of items) {
        // Only line items belonging to orders inside the range, and only from
        // reportable orders — test and cancelled ones are already excluded.
        if (!orderIds.has(item.order_shopify_id)) continue;

        const key = item.product_shopify_id ?? `deleted:${item.title}`;
        const bucket = byProduct.get(key) ?? { title: item.title, units_sold: 0, revenue_cents: 0 };
        bucket.units_sold += item.quantity ?? 0;
        bucket.revenue_cents +=
          Math.round(Number(item.unit_price ?? 0) * 100) * (item.quantity ?? 0) -
          Math.round(Number(item.total_discount ?? 0) * 100);
        byProduct.set(key, bucket);
      }

      return {
        rows: [...byProduct.values()]
          .map(({ revenue_cents, ...rest }) => ({ ...rest, revenue: revenue_cents / 100 }))
          .sort((a, b) => b.units_sold - a.units_sold || b.revenue - a.revenue)
          .slice(0, limit),
      };
    },
  },

  product_catalog: {
    description: 'A summary of the product catalogue: how many products, by status, and total inventory.',
    answers: ['how many products do we sell?', 'how many are draft?', 'what is our stock level?'],
    params: {},
    async run() {
      const products = await selectAll(() =>
        readClient().from('products').select('status,total_inventory')
      );

      const byStatus = {};
      let inventory = 0;
      for (const p of products) {
        const status = p.status ?? 'UNKNOWN';
        byStatus[status] = (byStatus[status] ?? 0) + 1;
        inventory += p.total_inventory ?? 0;
      }
      return { rows: [{ product_count: products.length, by_status: byStatus, total_inventory: inventory }] };
    },
  },

  order_lookup: {
    description: 'Look up one specific order by its name, e.g. "#1001", including its line items.',
    answers: ['what was in order 1001?', 'show me order #1004'],
    params: { order_name: 'required' },
    async run({ order_name }) {
      const name = String(order_name).trim().startsWith('#')
        ? String(order_name).trim()
        : `#${String(order_name).trim()}`;

      const { data: orders, error } = await readClient()
        .from('orders')
        .select('shopify_id,name,created_at,total_price,currency,financial_status,fulfillment_status,test,cancelled_at')
        .eq('name', name)
        .limit(1);
      if (error) throw new Error(error.message);
      if (orders.length === 0) return { rows: [] };

      const order = orders[0];
      const { data: items } = await readClient()
        .from('order_line_items')
        .select('title,sku,quantity,unit_price,total_discount')
        .eq('order_shopify_id', order.shopify_id);

      return { rows: [{ ...order, line_items: items ?? [] }] };
    },
  },

  low_inventory: {
    description: 'Product variants at or below an inventory threshold.',
    answers: ['what is running low?', 'which products are out of stock?'],
    params: { threshold: 'optional' },
    async run({ threshold = 5 }) {
      // Embed the parent product's title. Without it the only identifier is
      // product_shopify_id, which is a Shopify gid — useless to the person
      // asking, who wants to know which product to reorder.
      const { data, error } = await readClient()
        .from('product_variants')
        .select('title,sku,inventory_quantity,price,product_shopify_id,product:products(title,status)')
        .lte('inventory_quantity', threshold)
        .order('inventory_quantity', { ascending: true })
        .limit(100);
      if (error) throw new Error(error.message);

      const rows = data.map(({ product, title, ...rest }) => ({
        product_title: product?.title ?? null,
        product_status: product?.status ?? null,
        // Shopify names the sole variant of a simple product "Default Title";
        // repeating that back adds nothing.
        variant_title: title === 'Default Title' ? null : title,
        ...rest,
      }));

      return {
        rows,
        meta: {
          threshold,
          caveat:
            'Shopify reports inventory_quantity 0 for variants that do not track inventory ' +
            '(gift cards, made-to-order items), and the sync does not record whether tracking ' +
            'is on. A row at 0 may therefore be untracked rather than out of stock. Say so ' +
            'rather than presenting every 0 as a stockout.',
        },
      };
    },
  },
};

export const QUERY_NAMES = Object.keys(QUERIES);

/**
 * Run a whitelisted query.
 *
 * Every response has the same shape, including `as_of` and the resolved range,
 * so an answer can never be reported without the context needed to check it.
 */
export async function runQuery(name, options = {}) {
  const query = QUERIES[name];
  if (!query) {
    throw new Error(
      `Unknown query "${name}".\nAvailable: ${QUERY_NAMES.join(', ')}\n` +
        `Run "node bin/query.js list" to see what each one answers.`
    );
  }

  const { timezone } = reportConfig();
  let range = null;

  if (query.params.range === 'required') {
    if (options.from || options.to) {
      if (!options.from || !options.to) {
        throw new Error('Both --from and --to are required when using explicit dates.');
      }
      range = explicitRange(options.from, options.to, timezone);
    } else if (options.range) {
      range = resolveRange(options.range, timezone);
    } else {
      throw new Error(
        `Query "${name}" needs a time period. Pass --range=<${RANGE_NAMES.join('|')}> ` +
          `or --from=YYYY-MM-DD --to=YYYY-MM-DD.`
      );
    }
  }

  if (query.params.order_name === 'required' && !options.order_name) {
    throw new Error(`Query "${name}" needs --order-name, e.g. --order-name="#1001".`);
  }

  const { rows, meta } = await query.run({ ...options, range });
  const info = await freshness();

  return {
    query: name,
    as_of: info.last_successful_sync_at,
    range,
    row_count: rows.length,
    rows,
    ...(meta ? { meta } : {}),
    ...(rows.length === 0
      ? {
          empty: true,
          note:
            'The database returned no rows for this query. That means there is no matching data — ' +
            'it does not mean the number is unknown, and it must not be filled in with an estimate.',
        }
      : {}),
  };
}
