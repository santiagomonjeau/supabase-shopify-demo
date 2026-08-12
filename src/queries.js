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
import { RANGE_NAMES, explicitRange, previousRange, resolveRange, zonedParts } from './dates.js';
import { reportConfig } from './config.js';

/** PostgREST caps a response at 1000 rows by default. Never truncate silently. */
const PAGE = 1000;

/**
 * Fetch every matching row, a page at a time.
 *
 * The `.order()` is not cosmetic and must not be removed. Each page is a
 * separate HTTP request, so a separate SQL statement, and SQL guarantees no row
 * order without ORDER BY. Without a stable sort key consecutive `.range()`
 * windows can overlap or skip rows — most likely while the sync is writing to
 * the same tables — and `revenue` would return a wrong total with exactly the
 * confidence of a right one.
 *
 * `shopify_id` is the sort key everywhere because every table paged through
 * here carries it, it is UNIQUE (so the order is total, with no ties left to
 * the planner), and it is already indexed.
 */
async function selectAll(builderFactory) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await builderFactory()
      .order('shopify_id', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

/**
 * How many rows match, without transferring any of them.
 *
 * `head: true` asks PostgREST for the count alone. This exists because
 * `row_count` is the number of rows *returned*, which on a capped query is the
 * cap — so a store that took 60 orders today would answer "50 orders" through a
 * list query. That is not an invented number, which makes it worse: it is a
 * true-looking one, and the agent would report it in good faith.
 */
async function countMatching(builder) {
  const { count, error } = await builder;
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/**
 * Is this PostgREST error "that column does not exist"?
 *
 * Used so a query can ask for a column added by a later migration and still
 * work — reporting the fact as unknown — against a database where the migration
 * has not been run. Postgres raises 42703; PostgREST also has its own PGRST204
 * for a column missing from its schema cache.
 */
export function isMissingColumn(error, column) {
  if (!error) return false;
  if (error.code === '42703' || error.code === 'PGRST204') return true;
  return typeof error.message === 'string' && error.message.includes(column);
}

/** Sum money in integer cents; floats drift once you add enough of them. */
function sumMoneyCents(rows, field) {
  return rows.reduce((total, row) => total + Math.round(Number(row[field] ?? 0) * 100), 0);
}

function sumMoney(rows, field) {
  return sumMoneyCents(rows, field) / 100;
}

/** A share as a percentage to one decimal, or null when there is no total. */
function sharePercent(part, whole) {
  if (!whole) return null;
  return Math.round((part / whole) * 1000) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * A base table, with soft-deleted rows already excluded.
 *
 * Every general query must go through this. Records Shopify no longer returns
 * are marked `deleted_at` rather than removed, so without the filter a deleted
 * product would still be counted and "how many products do we have" would be
 * wrong in the direction nobody checks.
 *
 * It returns the builder, so `.gte()`, `.order()` and `.limit()` still chain.
 *
 * `reportable_orders` needs no wrapper -- the view already filters deleted rows
 * alongside test and cancelled ones, which is why order queries read the view.
 *
 * The one deliberate exception is `order_lookup`: asked for a specific order by
 * name, answering "no such order" when the row is right there would be worse
 * than reporting it and saying it is gone. See the guard in
 * test/soft-delete.test.js, which fails if any other query reads a base table
 * directly.
 */
function live(table, columns, options) {
  return readClient().from(table).select(columns, options).is('deleted_at', null);
}

/** Reportable orders inside a range. The one way any query reaches order rows. */
function ordersIn(range, columns) {
  return selectAll(() =>
    readClient()
      .from('reportable_orders')
      .select(columns)
      .gte('created_at', range.from)
      .lt('created_at', range.to)
  );
}

/** Line items belonging to a set of order ids. Filtered here, not in the agent. */
async function lineItemsFor(orderIds, columns) {
  if (orderIds.size === 0) return [];
  const items = await selectAll(() => live('order_line_items', columns));
  return items.filter((item) => orderIds.has(item.order_shopify_id));
}

/**
 * Percent change, or null when there is no baseline to change from.
 *
 * Returned by the query rather than left to the agent: "up 40%" is exactly the
 * kind of number an agent invents, and dividing by a zero baseline is undefined
 * rather than "up 100%".
 */
function percentChange(current, previous) {
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/** Median of a numeric list; the mean of the middle two when the count is even. */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : round2((sorted[mid - 1] + sorted[mid]) / 2);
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
      const inWindow = (columns, options) =>
        readClient()
          .from('reportable_orders')
          .select(columns, options)
          .gte('created_at', range.from)
          .lt('created_at', range.to);

      // The true total first, so a capped list cannot be read as a count.
      const total = await countMatching(inWindow('shopify_id', { count: 'exact', head: true }));

      const { data, error } = await inWindow(
        'name,created_at,total_price,currency,financial_status,fulfillment_status,customer_shopify_id'
      )
        // created_at is not unique — two orders can share a second — so the id
        // breaks ties and keeps the page boundary deterministic.
        .order('created_at', { ascending: false })
        .order('shopify_id', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);

      return {
        rows: data,
        meta: {
          total_matching: total,
          returned: data.length,
          limit,
          caveat:
            'This is a list, not a count. row_count is how many rows came back; total_matching ' +
            'is how many orders are in the range. Quote total_matching when asked how many.',
        },
      };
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
      const inWindow = (columns, options) =>
        live('products', columns, options).gte('created_at', range.from).lt('created_at', range.to);

      const total = await countMatching(inWindow('shopify_id', { count: 'exact', head: true }));

      const { data, error } = await inWindow(
        'title,handle,status,vendor,product_type,total_inventory,created_at'
      )
        .order('created_at', { ascending: false })
        .order('shopify_id', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);

      return {
        rows: data,
        meta: {
          total_matching: total,
          returned: data.length,
          limit,
        },
      };
    },
  },

  top_products: {
    description:
      'Best-selling products in a date range, by units sold and revenue, each with its share of the period’s product sales.',
    answers: [
      'what sold best this week?',
      'top products',
      'which product made the most money?',
      'what percentage of revenue came from our top product?',
    ],
    params: { range: 'required', limit: 'optional', by: 'optional' },
    async run({ range, limit = 10, by = 'units' }) {
      if (by !== 'units' && by !== 'revenue') {
        throw new Error(`--by must be "units" or "revenue" (got ${JSON.stringify(by)}).`);
      }

      const orders = await selectAll(() =>
        readClient()
          .from('reportable_orders')
          .select('shopify_id,total_price')
          .gte('created_at', range.from)
          .lt('created_at', range.to)
      );
      if (orders.length === 0) return { rows: [] };

      const orderIds = new Set(orders.map((o) => o.shopify_id));
      const items = await selectAll(() =>
        live('order_line_items', 'order_shopify_id,product_shopify_id,title,quantity,unit_price,total_discount')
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

      // Totals across EVERY product that sold, computed before the list is cut
      // to `limit` — otherwise the shares would be shares of the top ten, which
      // is a different and much larger number wearing the same label.
      const all = [...byProduct.values()];
      const productRevenueCents = all.reduce((sum, p) => sum + p.revenue_cents, 0);
      const unitsSold = all.reduce((sum, p) => sum + p.units_sold, 0);
      const orderRevenueCents = all.length ? sumMoneyCents(orders, 'total_price') : 0;

      const scored = all.map(({ revenue_cents, ...rest }) => ({
        ...rest,
        revenue: revenue_cents / 100,
        // Returned rather than left to the agent. "The top product was 34% of
        // revenue" is exactly the figure that gets divided out by hand, against
        // whichever total was nearest, and quoted with confidence.
        share_of_product_revenue_percent: sharePercent(revenue_cents, productRevenueCents),
        share_of_units_percent: sharePercent(rest.units_sold, unitsSold),
      }));

      const byUnits = [...scored].sort((a, b) => b.units_sold - a.units_sold || b.revenue - a.revenue);
      const byRevenue = [...scored].sort((a, b) => b.revenue - a.revenue || b.units_sold - a.units_sold);

      // "The top product" is two different products whenever a cheap item
      // outsells an expensive one, which is most stores most of the time. Both
      // leaders are named here so nothing downstream has to infer one from the
      // row order — reading row 0 and calling it the revenue leader is a wrong
      // answer that looks like a transcription, and it is the failure this
      // query saw the first time it returned a revenue share.
      // Each leader carries BOTH measures, not just the one it leads on. The
      // natural follow-up — "our best seller by units is only 4% of revenue" —
      // otherwise sends the reader back into the rows to pair up four numbers
      // by hand, and that is where they get crossed: observed 2026-08-12, an
      // answer that quoted the units leader's share of *units* as its share of
      // *revenue*. Every figure was real and none was invented; two were simply
      // swapped. Putting the comparison in one object removes the step.
      const leader = (row) =>
        row
          ? {
              title: row.title,
              units_sold: row.units_sold,
              revenue: row.revenue,
              share_of_units_percent: row.share_of_units_percent,
              share_of_product_revenue_percent: row.share_of_product_revenue_percent,
            }
          : null;

      const topByUnits = leader(byUnits[0]);
      const topByRevenue = leader(byRevenue[0]);
      const differ = Boolean(byUnits[0] && byRevenue[0] && byUnits[0].title !== byRevenue[0].title);

      return {
        rows: (by === 'revenue' ? byRevenue : byUnits).slice(0, limit),
        meta: {
          currency: reportConfig().currency,
          sorted_by: by,
          top_by_units: topByUnits,
          top_by_revenue: topByRevenue,
          top_product_differs_by_measure: differ,
          ...(differ
            ? {
                ambiguity:
                  `"Top product" means two different products here: ${topByUnits.title} sold the ` +
                  `most units, ${topByRevenue.title} made the most money. Say which measure you ` +
                  `are using, or give both. Do not take the first row as "the top product" — the ` +
                  `rows are sorted by ${by}, and calling that the leader on the other measure ` +
                  `would be a wrong answer dressed as a quoted one.`,
              }
            : {}),
          total_matching: all.length,
          returned: Math.min(all.length, limit),
          products_sold_in_range: all.length,
          units_sold_in_range: unitsSold,
          product_revenue_in_range: productRevenueCents / 100,
          order_revenue_in_range: orderRevenueCents / 100,
          share_denominator: 'product_revenue_in_range',
          share_basis:
            'Shares are of product_revenue_in_range — what the products themselves sold for, ' +
            'summed over every product in the period, not just the ones listed. That is NOT ' +
            'the same as order revenue: product revenue is line items only, so it excludes tax ' +
            'and shipping and is normally the smaller figure. Both totals are given so the gap ' +
            'is visible. When quoting a share, say it is a share of product sales, and never ' +
            'divide a product revenue by order revenue — the two are different bases and the ' +
            'result would be wrong in a way that looks plausible.',
          caveat:
            'Line-item revenue is net of line discounts and gross of refunds. A product deleted ' +
            'from the catalogue after it sold still appears, keyed by its title.',
        },
      };
    },
  },

  product_catalog: {
    description: 'A summary of the product catalogue: how many products, by status, and total inventory.',
    answers: ['how many products do we sell?', 'how many are draft?', 'what is our stock level?'],
    params: {},
    async run() {
      const products = await selectAll(() =>
        live('products', 'status,total_inventory')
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

      // Deliberately reads the base table, not `live()`. Asked for one specific
      // order by name, "no such order" would be a worse answer than "here it is,
      // and Shopify no longer has it". `deleted_at` is selected so the agent can
      // say which of the two it is instead of implying the order is current.
      const { data: orders, error } = await readClient()
        .from('orders')
        .select(
          'shopify_id,name,created_at,total_price,currency,financial_status,fulfillment_status,test,cancelled_at,deleted_at'
        )
        .eq('name', name)
        .limit(1);
      if (error) throw new Error(error.message);
      if (orders.length === 0) return { rows: [] };

      const order = orders[0];
      // Line items are read live: if the order itself is deleted its items are
      // too, and the note below carries that fact.
      const { data: items } = await live('order_line_items', 'title,sku,quantity,unit_price,total_discount')
        .eq('order_shopify_id', order.shopify_id);

      return {
        rows: [
          {
            ...order,
            line_items: items ?? [],
            ...(order.deleted_at
              ? {
                  no_longer_in_shopify: true,
                  caveat:
                    `This order was removed from Shopify (noticed ${order.deleted_at}). It is kept ` +
                    `for history and is excluded from every count and revenue figure.`,
                }
              : {}),
          },
        ],
      };
    },
  },

  low_inventory: {
    description:
      'Product variants at or below an inventory threshold, each saying whether Shopify actually tracks its stock — so a real stockout can be told apart from a variant that simply does not count inventory.',
    answers: ['what is running low?', 'which products are out of stock?'],
    params: { threshold: 'optional', limit: 'optional' },
    async run({ threshold = 5, limit = 100 }) {
      // Embed the parent product's title. Without it the only identifier is
      // product_shopify_id, which is a Shopify gid — useless to the person
      // asking, who wants to know which product to reorder.
      const COLUMNS =
        'title,sku,inventory_quantity,price,product_shopify_id,product:products(title,status)';

      const atOrBelow = (columns, options) =>
        live('product_variants', columns, options).lte('inventory_quantity', threshold);

      const total = await countMatching(atOrBelow('shopify_id', { count: 'exact', head: true }));

      const fetch = (columns) =>
        atOrBelow(columns)
          .order('inventory_quantity', { ascending: true })
          // Every row that matters is at 0, so inventory_quantity leaves the
          // order among them entirely to the planner. The id settles it.
          .order('shopify_id', { ascending: true })
          .limit(limit);

      // The tracking flag is a later addition to the schema. If the migration
      // has not been run the query still works and says the split is unknown,
      // rather than failing or — far worse — quietly implying every 0 is a
      // stockout. See supabase/migrations/2026-08-12-inventory-tracked.sql.
      let schemaNote = null;
      let { data, error } = await fetch(`${COLUMNS},inventory_tracked`);
      if (error && isMissingColumn(error, 'inventory_tracked')) {
        schemaNote =
          'The database has no inventory_tracked column yet, so a 0 here cannot be told apart ' +
          'from a variant that does not track inventory. Run ' +
          'supabase/migrations/2026-08-12-inventory-tracked.sql and then a full sync ' +
          '(`node bin/sync.js`) to populate it.';
        ({ data, error } = await fetch(COLUMNS));
      }
      if (error) throw new Error(error.message);

      const rows = data.map(({ product, title, inventory_tracked, ...rest }) => ({
        product_title: product?.title ?? null,
        product_status: product?.status ?? null,
        // Shopify names the sole variant of a simple product "Default Title";
        // repeating that back adds nothing.
        variant_title: title === 'Default Title' ? null : title,
        // true  — Shopify counts stock here, so 0 is a genuine stockout.
        // false — it does not, so 0 carries no meaning at all.
        // null  — not synced yet. Unknown, and not to be guessed at.
        inventory_tracked: inventory_tracked ?? null,
        ...rest,
      }));

      const unknown = rows.filter((r) => r.inventory_tracked === null).length;
      const untracked = rows.filter((r) => r.inventory_tracked === false).length;
      const stockouts = rows.filter(
        (r) => r.inventory_tracked === true && (r.inventory_quantity ?? 0) <= 0
      ).length;

      return {
        rows,
        meta: {
          threshold,
          total_matching: total,
          returned: rows.length,
          tracking_known: unknown === 0,
          tracked_count: rows.length - untracked - unknown,
          untracked_count: untracked,
          unknown_tracking_count: unknown,
          genuine_stockout_count: unknown === 0 ? stockouts : null,
          ...(schemaNote ? { schema_note: schemaNote } : {}),
          caveat:
            (unknown === 0
              ? 'Each row carries inventory_tracked, read from Shopify. false means the variant ' +
                'does not track inventory at all (gift cards, made-to-order items), so its 0 is ' +
                'not a stockout and it does not need reordering — report those separately. Only ' +
                'a row with inventory_tracked true and 0 on hand is out of stock. This split ' +
                'comes from the database: quote it as given and do not reclassify a row yourself.'
              : 'Shopify reports inventory_quantity 0 both for a real stockout and for variants ' +
                'that do not track inventory (gift cards, made-to-order items). Rows with ' +
                'inventory_tracked null have not been synced since that flag was added, so ' +
                'which is which is UNKNOWN for them. Say so. Do not decide it from the product ' +
                'title or from anything else — the database holds nothing to decide it on.') +
            ' Stock levels are as of the last sync, not live.',
        },
      };
    },
  },

  inventory_cover: {
    description:
      'How long stock will last at the rate it has been selling: units sold per day over a range, against units on hand, expressed as days of cover. NOTE: --threshold here is a number of DAYS, not units (low_inventory is the units one).',
    answers: [
      'what will we run out of first?',
      'what do we need to reorder?',
      'how long will the current stock last?',
    ],
    params: { range: 'required', threshold: 'optional', limit: 'optional' },
    async run({ range, threshold, limit = 25 }) {
      // A rate needs a window. all_time's window starts in 1970, so dividing by
      // it produces a number that looks like a sales rate and is not one.
      if (range.name === 'all_time') {
        throw new Error(
          'all_time would measure the sales rate since 1970, which is not a rate anyone means. ' +
            'Pass a bounded range such as --range=last_30_days, or explicit --from/--to dates.'
        );
      }
      const days = Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86400000);

      const orders = await ordersIn(range, 'shopify_id');
      const items = await lineItemsFor(
        new Set(orders.map((o) => o.shopify_id)),
        'order_shopify_id,variant_shopify_id,quantity'
      );

      const soldByVariant = new Map();
      // A line item whose variant was deleted from the catalogue has no variant
      // id to join on. Those units are counted here rather than dropped, so the
      // meta can say how much of the period's demand this answer does not cover.
      let unlinkedUnits = 0;
      for (const item of items) {
        const units = item.quantity ?? 0;
        if (!item.variant_shopify_id) {
          unlinkedUnits += units;
          continue;
        }
        soldByVariant.set(
          item.variant_shopify_id,
          (soldByVariant.get(item.variant_shopify_id) ?? 0) + units
        );
      }

      const variants = await selectAll(() =>
        live(
          'product_variants',
          'shopify_id,title,sku,inventory_quantity,product:products(title,status)'
        )
      );
      const byId = new Map(variants.map((v) => [v.shopify_id, v]));

      const rows = [];
      let soldButGone = 0;
      for (const [variantId, units] of soldByVariant) {
        if (units <= 0) continue; // no units, no rate — a zero-quantity line
        const variant = byId.get(variantId);
        if (!variant) {
          soldButGone += 1;
          continue;
        }

        const onHand = variant.inventory_quantity ?? 0;
        const perDay = units / days;
        rows.push({
          product_title: variant.product?.title ?? null,
          product_status: variant.product?.status ?? null,
          // Shopify names the sole variant of a simple product "Default Title".
          variant_title: variant.title === 'Default Title' ? null : variant.title,
          sku: variant.sku,
          units_sold: units,
          // Displayed to three places; days_of_cover below divides by the
          // unrounded rate, or a slow seller's cover would swing by weeks.
          units_per_day: Math.round(perDay * 1000) / 1000,
          units_on_hand: onHand,
          days_of_cover: Math.round((onHand / perDay) * 10) / 10,
        });
      }

      const sorted = rows.sort((a, b) => a.days_of_cover - b.days_of_cover);
      const matching =
        threshold === undefined ? sorted : sorted.filter((row) => row.days_of_cover <= threshold);

      return {
        rows: matching.slice(0, limit),
        meta: {
          range_days: days,
          ...(threshold === undefined ? {} : { threshold, threshold_unit: 'days of cover' }),
          variants_sold_in_range: rows.length,
          matching_variant_count: matching.length,
          total_matching: matching.length,
          returned: Math.min(matching.length, limit),
          units_sold_on_variants_no_longer_in_catalogue: unlinkedUnits,
          variants_sold_then_removed: soldButGone,
          how_computed:
            'units_per_day = units_sold / range_days. days_of_cover = units_on_hand / units_per_day, ' +
            'using the unrounded rate — dividing by the displayed units_per_day gives a slightly ' +
            'different figure, so quote days_of_cover as returned rather than recomputing it.',
          caveat:
            'days_of_cover is units on hand divided by the average daily rate over this range. ' +
            'It is a run rate, not a forecast — it assumes the coming days sell exactly like the ' +
            'ones measured. Do not turn it into a stockout date. Only variants that SOLD in the ' +
            'range appear, so this is not a list of everything that is low (low_inventory is ' +
            'that list). Over a short range the rate is too noisy to reorder on. Stock levels ' +
            'are as of the last sync, and a variant that does not track inventory reports 0 on ' +
            'hand and so shows 0 days of cover without being out of stock.',
        },
      };
    },
  },

  orders_above: {
    description:
      'Orders worth more than a given amount, with the count. Defaults to all time. Excludes test and cancelled orders.',
    answers: [
      'how many orders exceed $1000?',
      'which orders were over 500?',
      'any big orders this month?',
    ],
    params: { amount: 'required', range: 'optional', limit: 'optional' },
    async run({ amount, range, limit = 100 }) {
      const rows = await ordersIn(
        range,
        'name,created_at,total_price,currency,financial_status,fulfillment_status'
      );

      // Strictly greater: "over $1000" does not include an order of exactly
      // $1000, and the boundary is where a wrong count comes from.
      const above = rows
        .filter((row) => Number(row.total_price) > amount)
        .sort((a, b) => Number(b.total_price) - Number(a.total_price));

      return {
        rows: above.slice(0, limit),
        meta: {
          amount,
          currency: reportConfig().currency,
          matching_order_count: above.length,
          total_matching: above.length,
          orders_in_range: rows.length,
          share_of_orders_percent: sharePercent(above.length, rows.length),
          returned: Math.min(above.length, limit),
          comparison: `total_price > ${amount} (strictly greater; an order of exactly ${amount} is not counted)`,
          caveat: 'Order totals are gross. Refunds are not subtracted.',
        },
      };
    },
  },

  order_value_bands: {
    description:
      'How order values are distributed: how many orders and how much revenue fall in each value band, plus smallest, median and largest order.',
    answers: [
      'what does a typical order look like?',
      'how are order values spread?',
      'how many small orders vs large ones?',
    ],
    params: { range: 'optional' },
    async run({ range }) {
      const orders = await ordersIn(range, 'total_price');
      if (orders.length === 0) return { rows: [] };

      const EDGES = [0, 50, 100, 250, 500, 1000, Infinity];
      const bands = EDGES.slice(0, -1).map((lower, i) => ({
        band: EDGES[i + 1] === Infinity ? `${lower}+` : `${lower}–${EDGES[i + 1]}`,
        lower,
        upper: EDGES[i + 1] === Infinity ? null : EDGES[i + 1],
        order_count: 0,
        revenue_cents: 0,
      }));

      const values = [];
      for (const order of orders) {
        const value = Number(order.total_price ?? 0);
        values.push(value);
        // Half-open bands: an order of exactly 100 lands in 100–250, not 50–100.
        // A negative total (should not exist, but the column allows it) would
        // match no band, so clamp it into the lowest rather than the highest.
        const found = bands.findIndex((band) => value >= band.lower && (band.upper === null || value < band.upper));
        const bucket = bands[found === -1 ? 0 : found];
        bucket.order_count += 1;
        bucket.revenue_cents += Math.round(value * 100);
      }

      return {
        rows: bands.map(({ revenue_cents, ...rest }) => ({ ...rest, revenue: revenue_cents / 100 })),
        meta: {
          currency: reportConfig().currency,
          order_count: orders.length,
          smallest_order: Math.min(...values),
          median_order: median(values),
          largest_order: Math.max(...values),
          bands: 'Half-open: lower bound inclusive, upper bound exclusive.',
          caveat: 'Order totals are gross. Refunds are not subtracted.',
        },
      };
    },
  },

  period_comparison: {
    description:
      'A date range measured against the equal-length window immediately before it: orders, revenue and average order value, with the change already calculated.',
    answers: [
      'are we up or down on last month?',
      'how does this week compare to last week?',
      'is revenue growing?',
    ],
    params: { range: 'required' },
    async run({ range }) {
      const { timezone, currency } = reportConfig();
      const previous = previousRange(range, timezone);
      if (!previous) {
        throw new Error(
          'all_time has no period before it to compare against. Pass a bounded range such as ' +
            '--range=last_month, or explicit --from/--to dates.'
        );
      }

      const measure = async (window) => {
        const orders = await ordersIn(window, 'total_price');
        const revenue = sumMoney(orders, 'total_price');
        return {
          order_count: orders.length,
          revenue,
          average_order_value: orders.length ? round2(revenue / orders.length) : null,
        };
      };

      const current = await measure(range);
      const before = await measure(previous);

      return {
        rows: [
          {
            current_period: { ...range, ...current },
            previous_period: { ...previous, ...before },
            change: {
              order_count: current.order_count - before.order_count,
              order_count_percent: percentChange(current.order_count, before.order_count),
              revenue: round2(current.revenue - before.revenue),
              revenue_percent: percentChange(current.revenue, before.revenue),
            },
            currency,
          },
        ],
        meta: {
          caveat:
            'A percent change of null means the previous period was zero, so there is no ' +
            'baseline to grow from — report the two figures instead of a percentage. ' +
            'Revenue is gross of refunds in both periods.',
        },
      };
    },
  },

  fulfillment_backlog: {
    description:
      'What is waiting to be shipped: orders grouped by fulfillment status, and the oldest unfulfilled orders with how long they have been waiting.',
    answers: [
      'what still needs shipping?',
      'how many orders are unfulfilled?',
      'what is our oldest open order?',
    ],
    params: { range: 'optional', limit: 'optional' },
    async run({ range, limit = 25 }) {
      const orders = await ordersIn(
        range,
        'name,created_at,total_price,financial_status,fulfillment_status'
      );

      const byStatus = {};
      for (const order of orders) {
        const status = order.fulfillment_status ?? 'UNKNOWN';
        byStatus[status] = (byStatus[status] ?? 0) + 1;
      }

      const now = Date.now();
      const isOpen = (o) => (o.fulfillment_status ?? 'UNFULFILLED') !== 'FULFILLED';
      const openOrders = orders.filter(isOpen);
      const open = openOrders
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(0, limit)
        .map((o) => ({
          ...o,
          waiting_days: Math.floor((now - new Date(o.created_at).getTime()) / 86400000),
        }));

      return {
        rows: open,
        meta: {
          by_fulfillment_status: byStatus,
          // Shares are returned, not left to be divided out: "how much of the
          // backlog" is the natural follow-up to "how big is the backlog".
          by_fulfillment_status_share_percent: Object.fromEntries(
            Object.entries(byStatus).map(([status, count]) => [
              status,
              sharePercent(count, orders.length),
            ])
          ),
          orders_in_range: orders.length,
          open_order_count: openOrders.length,
          open_order_share_percent: sharePercent(openOrders.length, orders.length),
          open_order_value: sumMoney(openOrders, 'total_price'),
          total_matching: openOrders.length,
          returned: open.length,
          currency: reportConfig().currency,
          caveat:
            'waiting_days is measured from now, but fulfillment status is only as fresh as the ' +
            'last sync — an order shipped since then still shows as open here.',
        },
      };
    },
  },

  payment_status: {
    description:
      'Orders and their value grouped by payment status — paid, pending, refunded, partially refunded.',
    answers: [
      'how much is still unpaid?',
      'have we had any refunds?',
      'how many orders are pending payment?',
    ],
    params: { range: 'optional' },
    async run({ range }) {
      const orders = await ordersIn(range, 'financial_status,total_price');

      const byStatus = new Map();
      for (const order of orders) {
        const status = order.financial_status ?? 'UNKNOWN';
        const bucket = byStatus.get(status) ?? { financial_status: status, order_count: 0, value_cents: 0 };
        bucket.order_count += 1;
        bucket.value_cents += Math.round(Number(order.total_price ?? 0) * 100);
        byStatus.set(status, bucket);
      }

      const totalValueCents = sumMoneyCents(orders, 'total_price');

      return {
        rows: [...byStatus.values()]
          .map(({ value_cents, ...rest }) => ({
            ...rest,
            value: value_cents / 100,
            // "How much of our money is still unpaid?" is a share question, and
            // a share the agent works out itself is a share it can get wrong.
            share_of_orders_percent: sharePercent(rest.order_count, orders.length),
            share_of_value_percent: sharePercent(value_cents, totalValueCents),
          }))
          .sort((a, b) => b.value - a.value),
        meta: {
          currency: reportConfig().currency,
          orders_in_range: orders.length,
          total_value: totalValueCents / 100,
          caveat:
            'A REFUNDED status shows the order total, not the amount refunded — refund amounts ' +
            'are not stored. Cancelled and test orders are excluded entirely, so they appear ' +
            'in no status here.',
        },
      };
    },
  },

  discounting: {
    description:
      'What discounting is going on. --by=orders (default): discounts given on orders in a range, and how discounted orders compare with undiscounted ones. --by=catalog: variants marked down right now against their compare-at price.',
    answers: [
      'how much did we give away in discounts?',
      'do discounted orders spend more?',
      'what is on sale right now?',
    ],
    params: { by: 'optional', range: 'optional', limit: 'optional' },
    async run({ by = 'orders', range, limit = 50 }) {
      if (by !== 'orders' && by !== 'catalog') {
        throw new Error(`--by must be "orders" or "catalog" (got ${JSON.stringify(by)}).`);
      }
      const { currency } = reportConfig();

      if (by === 'catalog') {
        // Catalogue state, not order history: the range does not apply, and
        // saying so beats returning a range-labelled answer that ignored it.
        const variants = await selectAll(() =>
          live(
            'product_variants',
            'title,sku,price,compare_at_price,inventory_quantity,product:products(title,status)'
          )
        );

        const marked = [];
        for (const v of variants) {
          const price = Number(v.price ?? 0);
          const was = v.compare_at_price === null ? null : Number(v.compare_at_price);
          // A compare-at price at or below the price is not a markdown; some
          // shops leave the field set to the same value after a sale ends.
          if (was === null || !(was > price)) continue;
          marked.push({
            product_title: v.product?.title ?? null,
            product_status: v.product?.status ?? null,
            variant_title: v.title === 'Default Title' ? null : v.title,
            sku: v.sku,
            price,
            compare_at_price: was,
            discount: round2(was - price),
            discount_percent: Math.round(((was - price) / was) * 1000) / 10,
            inventory_quantity: v.inventory_quantity,
          });
        }

        marked.sort((a, b) => b.discount_percent - a.discount_percent);
        return {
          rows: marked.slice(0, limit),
          meta: {
            grouped_by: by,
            currency,
            variant_count: variants.length,
            marked_down_count: marked.length,
            marked_down_share_percent: sharePercent(marked.length, variants.length),
            total_matching: marked.length,
            returned: Math.min(marked.length, limit),
            range_ignored:
              'This is the catalogue as of the last sync, not a period. Any range passed does not apply.',
            caveat:
              'compare_at_price is the "was" price the shop chose to display. It is not evidence ' +
              'the item ever sold at that price, so the percentage is the advertised depth, not a ' +
              'measured one. The database holds no cost prices, so what a markdown costs in margin ' +
              'cannot be answered.',
          },
        };
      }

      const orders = await ordersIn(range, 'subtotal_price,total_discounts,total_price');
      if (orders.length === 0) return { rows: [] };

      const groups = new Map([
        ['discounted', { group: 'discounted', order_count: 0, revenue_cents: 0, discount_cents: 0, gross_cents: 0 }],
        ['not_discounted', { group: 'not_discounted', order_count: 0, revenue_cents: 0, discount_cents: 0, gross_cents: 0 }],
      ]);

      for (const order of orders) {
        const discountCents = Math.round(Number(order.total_discounts ?? 0) * 100);
        const bucket = groups.get(discountCents > 0 ? 'discounted' : 'not_discounted');
        bucket.order_count += 1;
        bucket.revenue_cents += Math.round(Number(order.total_price ?? 0) * 100);
        bucket.discount_cents += discountCents;
        bucket.gross_cents += Math.round(Number(order.subtotal_price ?? 0) * 100) + discountCents;
      }

      const rows = [...groups.values()].map(
        ({ revenue_cents, discount_cents, gross_cents, ...rest }) => ({
          ...rest,
          revenue: revenue_cents / 100,
          // Returned rather than left to the agent: an average is exactly the
          // figure that gets divided out by hand and quietly rounded wrong.
          average_order_value: rest.order_count ? round2(revenue_cents / 100 / rest.order_count) : null,
          discounts_given: discount_cents / 100,
          discount_percent_of_gross: gross_cents
            ? Math.round((discount_cents / gross_cents) * 1000) / 10
            : null,
        })
      );

      const discounted = groups.get('discounted');
      return {
        rows,
        meta: {
          grouped_by: by,
          currency,
          orders_in_range: orders.length,
          discounted_order_count: discounted.order_count,
          discounted_order_share_percent:
            Math.round((discounted.order_count / orders.length) * 1000) / 10,
          total_discounts_given: discounted.discount_cents / 100,
          formula:
            'discount_percent_of_gross = total_discounts / (subtotal_price + total_discounts), ' +
            'summed across the group. Printed so the figure can be checked rather than trusted.',
          caveat:
            'These are the discounts Shopify recorded on the order, whatever their source — code, ' +
            'automatic discount or manual edit; the database does not say which. A difference in ' +
            'average order value between the two groups is not evidence the discount caused it. ' +
            'Revenue is gross of refunds, and there are no cost prices, so what the discounting ' +
            'cost in margin cannot be answered.',
        },
      };
    },
  },

  repeat_customers: {
    description:
      'How orders spread across customers: how many people bought once, twice, three or more times, and how much of the revenue each group accounts for. Covers only orders that carry a customer id, and says what share that is.',
    answers: [
      'how many repeat customers do we have?',
      'how much of our revenue is repeat business?',
      'do people buy more than once?',
    ],
    params: { range: 'optional' },
    async run({ range }) {
      const orders = await ordersIn(range, 'customer_shopify_id,total_price');
      const { currency } = reportConfig();
      if (orders.length === 0) return { rows: [] };

      const byCustomer = new Map();
      let anonymousOrders = 0;
      let anonymousCents = 0;

      for (const order of orders) {
        const cents = Math.round(Number(order.total_price ?? 0) * 100);
        const id = order.customer_shopify_id;
        // A guest checkout carries no customer id at all. It cannot be linked to
        // any other order, not even one from the same person.
        if (!id) {
          anonymousOrders += 1;
          anonymousCents += cents;
          continue;
        }
        const customer = byCustomer.get(id) ?? { order_count: 0, cents: 0 };
        customer.order_count += 1;
        customer.cents += cents;
        byCustomer.set(id, customer);
      }

      const identifiedOrders = orders.length - anonymousOrders;
      const identifiedCents = [...byCustomer.values()].reduce((sum, c) => sum + c.cents, 0);
      const coverage = Math.round((identifiedOrders / orders.length) * 1000) / 10;

      const shared = {
        currency,
        orders_in_range: orders.length,
        orders_with_customer_id: identifiedOrders,
        orders_without_customer_id: anonymousOrders,
        identified_order_share_percent: coverage,
        revenue_without_customer_id: anonymousCents / 100,
      };

      if (identifiedOrders === 0) {
        return {
          rows: [],
          meta: {
            ...shared,
            empty_note:
              `None of the ${orders.length} order(s) in this range carries a customer id, so repeat ` +
              'business cannot be measured at all. This is missing data, not a finding: it does ' +
              'NOT mean nobody bought twice. Say the data cannot answer it.',
            caveat:
              'Shopify only attaches a customer id when the buyer is identified at checkout. ' +
              'Nothing else in the database links two orders to one person — no name, no email.',
          },
        };
      }

      const BANDS = [
        { orders_per_customer: '1 order', min: 1, max: 1 },
        { orders_per_customer: '2 orders', min: 2, max: 2 },
        { orders_per_customer: '3+ orders', min: 3, max: Infinity },
      ];
      const bands = BANDS.map((band) => ({ ...band, customer_count: 0, order_count: 0, cents: 0 }));

      for (const customer of byCustomer.values()) {
        const band = bands.find((b) => customer.order_count >= b.min && customer.order_count <= b.max);
        band.customer_count += 1;
        band.order_count += customer.order_count;
        band.cents += customer.cents;
      }

      const repeatCustomers = bands
        .filter((b) => b.min >= 2)
        .reduce((sum, b) => sum + b.customer_count, 0);

      return {
        rows: bands.map(({ min, max, cents, ...rest }) => ({
          ...rest,
          revenue: cents / 100,
          share_of_identified_orders_percent:
            Math.round((rest.order_count / identifiedOrders) * 1000) / 10,
          share_of_identified_revenue_percent: identifiedCents
            ? Math.round((cents / identifiedCents) * 1000) / 10
            : null,
        })),
        meta: {
          ...shared,
          identified_customer_count: byCustomer.size,
          repeat_customer_count: repeatCustomers,
          revenue_with_customer_id: identifiedCents / 100,
          caveat:
            `Every figure in the rows describes only the ${identifiedOrders} order(s) that carry a ` +
            `customer id — ${coverage}% of the range. Orders without one cannot be linked to ` +
            'anyone, so repeat buying is UNDERSTATED by an unknown amount and the shares are ' +
            'shares of the identified subset, not of the store. Repeats are also only counted ' +
            'inside this range and inside what has been synced: a customer whose first order ' +
            'falls outside either looks like a first-time buyer. The database holds an opaque ' +
            'customer id and nothing else — no name, no email, no way to contact anyone.',
        },
      };
    },
  },

  sales_timing: {
    description:
      'When orders arrive: order count and revenue by hour of day or by day of week, in store local time.',
    answers: [
      'what time of day do we sell most?',
      'which day of the week is busiest?',
      'when should we schedule the newsletter?',
    ],
    params: { range: 'required', by: 'optional' },
    async run({ range, by = 'hour' }) {
      if (by !== 'hour' && by !== 'weekday') {
        throw new Error(`--by must be "hour" or "weekday" (got ${JSON.stringify(by)}).`);
      }

      const { timezone, currency } = reportConfig();
      const orders = await ordersIn(range, 'created_at,total_price');
      if (orders.length === 0) return { rows: [] };

      const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const buckets = new Map();
      for (const order of orders) {
        // Local wall-clock time: "we sell at 9pm" means 9pm in Buenos Aires.
        const parts = zonedParts(new Date(order.created_at), timezone);
        const key = by === 'hour' ? parts.hour : parts.weekday;
        const bucket = buckets.get(key) ?? {
          ...(by === 'hour' ? { hour: key, label: `${String(key).padStart(2, '0')}:00` } : { weekday: key, label: WEEKDAYS[key] }),
          order_count: 0,
          revenue_cents: 0,
        };
        bucket.order_count += 1;
        bucket.revenue_cents += Math.round(Number(order.total_price ?? 0) * 100);
        buckets.set(key, bucket);
      }

      return {
        rows: [...buckets.values()]
          .map(({ revenue_cents, ...rest }) => ({ ...rest, revenue: revenue_cents / 100 }))
          .sort((a, b) => (by === 'hour' ? a.hour - b.hour : ((a.weekday + 6) % 7) - ((b.weekday + 6) % 7))),
        meta: {
          grouped_by: by,
          timezone,
          currency,
          order_count: orders.length,
          caveat:
            'Only periods with at least one order appear; a missing hour or weekday had none. ' +
            'Over a short range these counts are too small to read as a pattern.',
        },
      };
    },
  },

  product_sales: {
    description:
      'How much a particular product sold: units, revenue and the orders it appeared in. Matches on product title or SKU.',
    answers: [
      'how many hoodies did we sell?',
      'how is the snowboard doing?',
      'which orders included the gift card?',
    ],
    params: { product: 'required', range: 'optional', limit: 'optional' },
    async run({ product, range, limit = 50 }) {
      const orders = await ordersIn(range, 'shopify_id,name,created_at');
      if (orders.length === 0) return { rows: [] };

      const byId = new Map(orders.map((o) => [o.shopify_id, o]));
      const items = await lineItemsFor(
        new Set(byId.keys()),
        'order_shopify_id,product_shopify_id,title,sku,quantity,unit_price,total_discount'
      );

      // Substring match, case-insensitive, on either title or SKU. Matching here
      // rather than in the agent keeps "which product did they mean" checkable.
      const needle = String(product).trim().toLowerCase();
      const matched = items.filter(
        (item) =>
          (item.title ?? '').toLowerCase().includes(needle) || (item.sku ?? '').toLowerCase().includes(needle)
      );

      const byProduct = new Map();
      for (const item of matched) {
        const key = item.product_shopify_id ?? `deleted:${item.title}`;
        const bucket = byProduct.get(key) ?? {
          title: item.title,
          sku: item.sku,
          units_sold: 0,
          revenue_cents: 0,
          orders: [],
        };
        bucket.units_sold += item.quantity ?? 0;
        bucket.revenue_cents +=
          Math.round(Number(item.unit_price ?? 0) * 100) * (item.quantity ?? 0) -
          Math.round(Number(item.total_discount ?? 0) * 100);
        const order = byId.get(item.order_shopify_id);
        if (order) bucket.orders.push({ name: order.name, created_at: order.created_at, quantity: item.quantity });
        byProduct.set(key, bucket);
      }

      return {
        rows: [...byProduct.values()]
          .map(({ revenue_cents, orders: seen, ...rest }) => ({
            ...rest,
            revenue: revenue_cents / 100,
            order_count: seen.length,
            orders: seen.slice(0, limit),
          }))
          .sort((a, b) => b.units_sold - a.units_sold),
        meta: {
          search_term: product,
          currency: reportConfig().currency,
          matching_products: byProduct.size,
          caveat:
            'This is a substring match on the product title and SKU as recorded on the order line, ' +
            'so it can match more than one product — check the titles returned before quoting a ' +
            'total. An empty result means nothing matched that term, not that the product sold zero.',
        },
      };
    },
  },

  never_sold_products: {
    description:
      'Catalogue products with no units sold in a date range. Defaults to all time, which means never sold.',
    answers: [
      'what is not selling?',
      'which products have never sold?',
      'what should we discontinue?',
    ],
    params: { range: 'optional', limit: 'optional' },
    async run({ range, limit = 100 }) {
      const products = await selectAll(() =>
        live('products', 'shopify_id,title,status,vendor,product_type,total_inventory,created_at')
      );
      const orders = await ordersIn(range, 'shopify_id');
      const sold = new Set(
        (await lineItemsFor(new Set(orders.map((o) => o.shopify_id)), 'order_shopify_id,product_shopify_id'))
          .map((item) => item.product_shopify_id)
          .filter(Boolean)
      );

      const unsold = products.filter((p) => !sold.has(p.shopify_id));
      return {
        rows: unsold.slice(0, limit).map(({ shopify_id, ...rest }) => rest),
        meta: {
          product_count: products.length,
          sold_product_count: sold.size,
          unsold_product_count: unsold.length,
          unsold_share_percent: sharePercent(unsold.length, products.length),
          total_matching: unsold.length,
          returned: Math.min(unsold.length, limit),
          caveat:
            'Includes draft and archived products, which were never on sale — check the status ' +
            'column before calling something a failure. A product added yesterday has had no ' +
            'chance to sell over a longer range.',
        },
      };
    },
  },

  inventory_value: {
    description:
      'The retail value of stock on hand: units and value across product variants, broken down by product status.',
    answers: [
      'how much stock are we holding?',
      'what is our inventory worth?',
      'how many units are on the shelf?',
    ],
    params: {},
    async run() {
      const variants = await selectAll(() =>
        live('product_variants', 'price,inventory_quantity,product_shopify_id,product:products(status)')
      );

      const byStatus = new Map();
      let totalUnits = 0;
      let totalCents = 0;
      let untracked = 0;

      for (const variant of variants) {
        const status = variant.product?.status ?? 'UNKNOWN';
        const units = variant.inventory_quantity ?? 0;
        const cents = Math.round(Number(variant.price ?? 0) * 100) * units;
        if (units === 0) untracked += 1;

        const bucket = byStatus.get(status) ?? { product_status: status, variant_count: 0, units: 0, value_cents: 0 };
        bucket.variant_count += 1;
        bucket.units += units;
        bucket.value_cents += cents;
        byStatus.set(status, bucket);

        totalUnits += units;
        totalCents += cents;
      }

      return {
        rows: [...byStatus.values()]
          .map(({ value_cents, ...rest }) => ({ ...rest, value: value_cents / 100 }))
          .sort((a, b) => b.value - a.value),
        meta: {
          currency: reportConfig().currency,
          variant_count: variants.length,
          total_units: totalUnits,
          total_value: totalCents / 100,
          variants_at_zero: untracked,
          caveat:
            'This is retail value — price times quantity on hand — not what the stock cost. ' +
            'The database holds no cost prices, so margin and stock cost cannot be answered. ' +
            'Variants that do not track inventory report 0 units and so contribute nothing.',
        },
      };
    },
  },

  catalog_breakdown: {
    description:
      'The shape of the catalogue: products and inventory grouped by vendor, product type, or status.',
    answers: [
      'which vendors do we carry?',
      'what types of product do we sell?',
      'how many products per brand?',
    ],
    params: { by: 'optional' },
    async run({ by = 'vendor' }) {
      const FIELDS = { vendor: 'vendor', product_type: 'product_type', status: 'status' };
      if (!FIELDS[by]) {
        throw new Error(`--by must be one of ${Object.keys(FIELDS).join(', ')} (got ${JSON.stringify(by)}).`);
      }

      const products = await selectAll(() =>
        live('products', 'vendor,product_type,status,total_inventory')
      );

      const groups = new Map();
      for (const p of products) {
        const key = p[FIELDS[by]] || '(not set)';
        const bucket = groups.get(key) ?? { [by]: key, product_count: 0, total_inventory: 0 };
        bucket.product_count += 1;
        bucket.total_inventory += p.total_inventory ?? 0;
        groups.set(key, bucket);
      }

      return {
        rows: [...groups.values()].sort((a, b) => b.product_count - a.product_count),
        meta: { grouped_by: by, product_count: products.length },
      };
    },
  },

  sync_history: {
    description:
      'Recent sync runs from Shopify: when each ran, whether it succeeded, how much it wrote, and any error.',
    answers: [
      'did the sync work?',
      'why is the data out of date?',
      'when did the sync last fail?',
    ],
    params: { limit: 'optional' },
    async run({ limit = 10 }) {
      const { data, error } = await readClient()
        .from('sync_runs')
        .select('started_at,finished_at,status,products_upserted,variants_upserted,orders_upserted,line_items_upserted,error_message')
        .order('started_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);

      return {
        rows: data,
        meta: {
          caveat:
            'A run with status "running" that never finished means the sync crashed or was ' +
            'interrupted. Only a "success" run updates the as_of date on every other answer. ' +
            'You cannot run the sync yourself — tell the person to run `npm run sync`.',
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
export async function runQuery(name, opts = {}) {
  let options = opts;
  const query = QUERIES[name];
  if (!query) {
    throw new Error(
      `Unknown query "${name}".\nAvailable: ${QUERY_NAMES.join(', ')}\n` +
        `Run "node bin/query.js list" to see what each one answers.`
    );
  }

  // Numeric parameters are coerced here rather than by the caller, so the CLI,
  // the eval harness and the report all agree — an --amount that arrives as the
  // string "1000" must not behave differently from the number 1000.
  for (const param of ['amount', 'limit', 'threshold']) {
    if (options[param] !== undefined && typeof options[param] !== 'number') {
      options = { ...options, [param]: Number(options[param]) };
    }
  }

  const { timezone } = reportConfig();
  let range = null;

  if (query.params.range) {
    if (options.from || options.to) {
      if (!options.from || !options.to) {
        throw new Error('Both --from and --to are required when using explicit dates.');
      }
      range = explicitRange(options.from, options.to, timezone);
    } else if (options.range) {
      range = resolveRange(options.range, timezone);
    } else if (query.params.range === 'optional') {
      // Optional means the question is not inherently time-bound ("how many
      // orders over $1000?"). all_time is the honest default, and it is
      // returned in the response so the answer still states what it covers.
      range = resolveRange('all_time', timezone);
    } else {
      throw new Error(
        `Query "${name}" needs a time period. Pass --range=<${RANGE_NAMES.join('|')}> ` +
          `or --from=YYYY-MM-DD --to=YYYY-MM-DD.`
      );
    }
  }

  // Every other required parameter, checked before the query runs so a missing
  // one is a clear error rather than an empty result the agent might report as
  // "no data".
  const EXAMPLES = {
    order_name: '--order-name="#1001"',
    amount: '--amount=1000',
    product: '--product="hoodie"',
  };
  for (const [param, requirement] of Object.entries(query.params)) {
    if (param === 'range' || requirement !== 'required') continue;
    if (options[param] === undefined || options[param] === '') {
      throw new Error(
        `Query "${name}" needs --${param.replace(/_/g, '-')}` +
          (EXAMPLES[param] ? `, e.g. ${EXAMPLES[param]}.` : '.')
      );
    }
  }

  if (query.params.amount && options.amount !== undefined && !Number.isFinite(options.amount)) {
    throw new Error(`--amount must be a number, e.g. --amount=1000.`);
  }

  const { rows, meta } = await query.run({ ...options, range });
  const info = await freshness();

  // `row_count` counts the rows returned, which on a capped query is the cap.
  // Any query that knows its true total reports it as `meta.total_matching`,
  // and the mismatch is surfaced here rather than left for the reader to spot,
  // because "50" is a true-looking number and would be quoted in good faith.
  const truncated = typeof meta?.total_matching === 'number' && meta.total_matching > rows.length;

  return {
    query: name,
    as_of: info.last_successful_sync_at,
    range,
    row_count: rows.length,
    ...(truncated
      ? {
          truncated: true,
          truncation_note:
            `This list was cut short: ${rows.length} row(s) shown of ${meta.total_matching} that match. ` +
            `row_count is NOT the answer to "how many" — use meta.total_matching, and say the list ` +
            `is partial. Ask for more with --limit if the rest are needed.`,
        }
      : {}),
    rows,
    ...(meta ? { meta } : {}),
    ...(rows.length === 0
      ? {
          empty: true,
          // The default reading of an empty result is "there is genuinely none".
          // A query may override it when that reading would be a lie: for
          // repeat_customers with no customer ids, the answer really is unknown,
          // and telling the agent otherwise would manufacture a finding.
          note:
            meta?.empty_note ??
            'The database returned no rows for this query. That means there is no matching data — ' +
              'it does not mean the number is unknown, and it must not be filled in with an estimate.',
        }
      : {}),
  };
}
