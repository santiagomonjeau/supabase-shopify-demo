/**
 * Building the daily report.
 *
 * Every number here comes from the same whitelisted queries the analyst agent
 * uses. This module chooses which queries to run and how to lay the answer out;
 * it does no arithmetic of its own beyond counting rows it was given, so any
 * figure in the report traces back to exactly one query.
 *
 * The report always states its own range and freshness, and says plainly when a
 * section is empty. "No orders yesterday" is a finding. A section that quietly
 * vanished, or a list silently cut at ten, would read as a complete report —
 * which is the kind of quiet wrongness this project exists to avoid.
 */

import { runQuery } from './queries.js';

export const SECTION_LIMIT = 10;

/** Money, always with its currency code — "$" alone is ambiguous in Argentina. */
export function money(amount, currency) {
  const n = Number(amount ?? 0);
  return `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export function localTime(iso, timezone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso));
}

export function longDate(isoDate, timezone) {
  // Parse as noon UTC so the date cannot slip a day either way.
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(`${isoDate}T12:00:00Z`));
}

/**
 * How stale is the data behind this report?
 *
 * A report gets read as if it were current, so an old sync has to be stated
 * loudly rather than tucked into a footnote. Returns null when it is fine.
 */
export function freshnessWarning(asOf, timezone, now = Date.now()) {
  if (!asOf) {
    return 'No successful sync has been recorded. These figures cannot be trusted — run `npm run sync`.';
  }

  const hours = (now - new Date(asOf).getTime()) / 3_600_000;
  if (hours < 24) return null;

  const days = Math.floor(hours / 24);
  return (
    `The last successful sync was ${days === 1 ? 'a day' : `${days} days`} ago ` +
    `(${localTime(asOf, timezone)} on ${asOf.slice(0, 10)}). ` +
    `Anything that happened since is missing from this report. Run \`npm run sync\`.`
  );
}

/** A low-stock variant, named the way the person reordering it would. */
export function variantName(v) {
  const product = v.product_title ?? v.sku ?? 'Unknown product';
  return v.variant_title ? `${product} — ${v.variant_title}` : product;
}

function lowStockBullet(v) {
  return `- **${v.product_title ?? v.sku ?? 'Unknown product'}**${
    v.variant_title ? ` — ${v.variant_title}` : ''
  }: ${v.inventory_quantity}`;
}

/** Split an over-fetched list into what to show and whether more exist. */
export function truncate(result, limit = SECTION_LIMIT) {
  return { rows: result.rows.slice(0, limit), more: result.row_count > limit };
}

/** True when the range covers exactly one local calendar day. */
export function isSingleDay(range) {
  const to = new Date(`${range.to_local_date_exclusive}T00:00:00Z`);
  const dayBefore = new Date(to.getTime() - 86_400_000).toISOString().slice(0, 10);
  return range.from_local_date === dayBefore;
}

/**
 * Run every query the report needs.
 *
 * Lists are fetched one row over the display limit, so a truncated section can
 * be identified without a second counting query.
 */
export async function gather(rangeArgs) {
  const [revenue, orders, products, top, lowStock, freshness] = await Promise.all([
    runQuery('revenue', rangeArgs),
    runQuery('orders_list', { ...rangeArgs, limit: SECTION_LIMIT + 1 }),
    runQuery('new_products', { ...rangeArgs, limit: SECTION_LIMIT + 1 }),
    runQuery('top_products', { ...rangeArgs, limit: 5 }),
    runQuery('low_inventory', {}),
    runQuery('data_freshness', {}),
  ]);

  return { revenue, orders, products, top, lowStock, freshness };
}

export function render(data, { timezone, currency, now = Date.now() } = {}) {
  const { revenue, orders, products, top, lowStock, freshness } = data;
  const totals = revenue.rows[0] ?? {};
  const range = revenue.range;
  const lines = [];

  const heading = isSingleDay(range)
    ? longDate(range.from_local_date, timezone)
    : `${longDate(range.from_local_date, timezone)} — ${range.to_local_date_exclusive} (exclusive)`;

  lines.push(`# Store report — ${heading}`, '');

  const warning = freshnessWarning(revenue.as_of, timezone, now);
  if (warning) lines.push(`> **Heads up.** ${warning}`, '');

  // ---------------------------------------------------------------- headline --
  const orderCount = totals.order_count ?? 0;

  lines.push('## The headline', '');
  if (orderCount === 0) {
    lines.push('**No orders in this period.** Nothing was sold, so there is no revenue to report.');
  } else {
    lines.push(
      `**${orderCount} order${orderCount === 1 ? '' : 's'}, ${money(totals.total_revenue, currency)}.** ` +
        `Average order ${money(totals.average_order_value, currency)}.`,
      '',
      `Of that total: ${money(totals.subtotal, currency)} goods, ` +
        `${money(totals.shipping, currency)} shipping, ` +
        `${money(totals.tax, currency)} tax, ` +
        `${money(totals.discounts, currency)} discounts.`
    );
  }
  lines.push(
    '',
    '_Revenue is gross — refunds are not synced, so nothing here is net of them. ' +
      'Test and cancelled orders are excluded._',
    ''
  );

  // ------------------------------------------------------------------ orders --
  lines.push('## New orders', '');
  const shownOrders = truncate(orders);
  if (orders.row_count === 0) {
    lines.push('None.');
  } else {
    lines.push('| Order | Time | Total | Payment | Fulfilment |', '|---|---|---|---|---|');
    for (const o of shownOrders.rows) {
      lines.push(
        `| ${o.name} | ${localTime(o.created_at, timezone)} | ${money(o.total_price, o.currency ?? currency)} ` +
          `| ${o.financial_status ?? '—'} | ${o.fulfillment_status ?? '—'} |`
      );
    }
    if (shownOrders.more) {
      lines.push('', `_The ${shownOrders.rows.length} most recent, of ${orderCount} in this period._`);
    }
  }
  lines.push('');

  // -------------------------------------------------------------- what sold --
  lines.push('## What sold', '');
  if (top.row_count === 0) {
    lines.push('Nothing sold in this period.');
  } else {
    lines.push('| Product | Units | Revenue |', '|---|---|---|');
    for (const p of top.rows) {
      lines.push(`| ${p.title} | ${p.units_sold} | ${money(p.revenue, currency)} |`);
    }
  }
  lines.push('');

  // ------------------------------------------------------------ new products --
  lines.push('## New products', '');
  const shownProducts = truncate(products);
  if (products.row_count === 0) {
    lines.push('None added in this period.');
  } else {
    for (const p of shownProducts.rows) {
      const status = p.status && p.status !== 'ACTIVE' ? ` _(${p.status.toLowerCase()})_` : '';
      lines.push(`- **${p.title}**${status} — ${p.total_inventory ?? 0} in stock`);
    }
    if (shownProducts.more) {
      lines.push('', `_The ${shownProducts.rows.length} most recent; there are more._`);
    }
  }
  lines.push('');

  // --------------------------------------------------------------- inventory --
  const threshold = lowStock.meta?.threshold ?? 5;
  lines.push('## Running low', '');

  if (lowStock.row_count === 0) {
    lines.push(`Nothing at or below ${threshold} units.`);
  } else if (lowStock.meta?.tracking_known) {
    // Every row says whether Shopify counts its stock, so the two kinds of zero
    // can be separated here instead of being handed to the reader as one list
    // with a warning attached. Only the first list is a reorder list.
    const reorder = lowStock.rows.filter((v) => v.inventory_tracked === true);
    const untracked = lowStock.rows.filter((v) => v.inventory_tracked === false);

    if (reorder.length === 0) {
      lines.push(`Nothing that tracks stock is at or below ${threshold} units.`);
    } else {
      lines.push(`At or below ${threshold} units:`, '');
      for (const v of reorder) lines.push(lowStockBullet(v));
    }

    if (untracked.length > 0) {
      // Singular and plural both read as English. The list names the variants,
      // so no examples are given here: naming a category the rows do not belong
      // to is how a reader ends up classifying them by name again.
      const one = untracked.length === 1;
      lines.push(
        '',
        `_${untracked.length} other variant${one ? '' : 's'} ` +
          `(${untracked.map(variantName).join(', ')}) ` +
          `report${one ? 's' : ''} 0 because Shopify does not count ` +
          `${one ? 'its' : 'their'} stock — inventory tracking is switched off. ` +
          `${one ? 'It is not a stockout and needs' : 'They are not stockouts and need'} ` +
          `no reorder._`
      );
    }
  } else {
    // The tracking flag is not in the database yet, so a 0 here may be a real
    // stockout or a variant that never counted stock. Nothing available can
    // tell them apart, and saying so beats implying a stockout.
    lines.push(`At or below ${threshold} units:`, '');
    for (const v of lowStock.rows) lines.push(lowStockBullet(v));
    lines.push(
      '',
      '_Shopify reports 0 both for a real stockout and for variants that do not track ' +
        'inventory, such as gift cards. This database does not yet record which is which, so ' +
        'treat this as a list to check rather than a list to reorder — run ' +
        '`supabase/migrations/2026-08-12-inventory-tracked.sql` and a full sync to separate them._'
    );
  }
  lines.push('');

  // ------------------------------------------------------------------ footer --
  const info = freshness.rows[0] ?? {};
  lines.push(
    '---',
    '',
    `Period ${range.from_local_date} to ${range.to_local_date_exclusive} (exclusive), ${timezone}. ` +
      `Data as of the last sync${
        revenue.as_of ? ` at ${localTime(revenue.as_of, timezone)} on ${revenue.as_of.slice(0, 10)}` : ' (none recorded)'
      }. ` +
      `Database holds ${info.product_count ?? 0} products and ${info.reportable_order_count ?? 0} reportable orders.`
  );

  return lines.join('\n');
}

/** The same figures, for feeding to something other than a person. */
export function toJson(data, { timezone, currency, now = Date.now() } = {}) {
  const orders = truncate(data.orders);
  const products = truncate(data.products);

  return {
    generated_at: new Date(now).toISOString(),
    timezone,
    currency,
    range: data.revenue.range,
    as_of: data.revenue.as_of,
    stale: Boolean(freshnessWarning(data.revenue.as_of, timezone, now)),
    totals: data.revenue.rows[0] ?? null,
    orders: orders.rows,
    orders_truncated: orders.more,
    top_products: data.top.rows,
    new_products: products.rows,
    new_products_truncated: products.more,
    low_inventory: {
      threshold: data.lowStock.meta?.threshold ?? null,
      // Carried through so a consumer cannot mistake "we don't know whether
      // this is a stockout" for "this is a stockout".
      tracking_known: data.lowStock.meta?.tracking_known ?? false,
      genuine_stockout_count: data.lowStock.meta?.genuine_stockout_count ?? null,
      rows: data.lowStock.rows,
    },
  };
}
