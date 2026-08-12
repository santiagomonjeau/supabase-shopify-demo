/**
 * Cleaning layer: raw Shopify GraphQL nodes -> flat rows matching the schema.
 *
 * Every function here is pure and offline, which is exactly why the test hook
 * can run against them on every save. The bugs this layer exists to prevent are
 * the quiet ones:
 *   - Shopify returns money as STRINGS ("12.50"). Concatenating instead of
 *     adding produces a plausible-looking wrong revenue figure.
 *   - Empty strings vs null. "" sorts and groups differently from NULL in SQL.
 *   - shopMoney vs presentmentMoney. Mixing currencies corrupts totals silently.
 */

/** Shopify money strings -> number, or null. Never NaN. */
export function money(value) {
  if (value === null || value === undefined) return null;
  // Only strings and numbers are money. Without this guard `Number(String([]))`
  // is 0, so a stray array would land in a revenue column as a silent zero.
  if (typeof value !== 'number' && typeof value !== 'string') return null;

  const raw = typeof value === 'number' ? value : String(value).trim();
  if (raw === '') return null;

  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // Guard against float drift before it reaches numeric(12,2).
  return Math.round(n * 100) / 100;
}

/** Pull the shop-currency amount out of a Shopify MoneyBag. */
export function shopAmount(moneyBag) {
  return money(moneyBag?.shopMoney?.amount);
}

/** Trim, and collapse empty strings to null so SQL grouping behaves. */
export function text(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/** Validate an ISO timestamp, or null. Rejects unparseable values loudly. */
export function timestamp(value, { field = 'timestamp', required = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) throw new TypeError(`Required ${field} is missing`);
    return null;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new TypeError(`Invalid ${field}: ${JSON.stringify(value)}`);
  return d.toISOString();
}

/** Integers, or null. Never NaN, never a float. */
export function integer(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null; // see money()
  const raw = typeof value === 'number' ? value : value.trim();
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * A real boolean, or null when Shopify did not say.
 *
 * `null` has to survive as null rather than collapsing to false. This backs
 * `inventory_tracked`, where false means "Shopify does not count this stock"
 * and null means "we do not know" — and treating the second as the first is how
 * an unsynced row becomes a confident claim about a stockout.
 */
export function boolean(value) {
  if (value === true || value === false) return value;
  return null;
}

/** "#1001" -> 1001. Returns null for unusual naming schemes rather than guessing. */
export function orderNumberFromName(name) {
  const match = /(\d+)\s*$/.exec(String(name ?? ''));
  return match ? Number(match[1]) : null;
}

/** Shopify sends tags as an array, but be tolerant of a comma string. */
export function tags(value) {
  if (Array.isArray(value)) return value.map((t) => String(t).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((t) => t.trim()).filter(Boolean);
  return [];
}

// ---------------------------------------------------------------- products --

export function toProductRow(node) {
  return {
    shopify_id: text(node.id),
    title: text(node.title) ?? '(untitled)',
    handle: text(node.handle),
    status: text(node.status),
    vendor: text(node.vendor),
    product_type: text(node.productType),
    tags: tags(node.tags),
    total_inventory: integer(node.totalInventory),
    created_at: timestamp(node.createdAt, { field: 'product.createdAt', required: true }),
    updated_at: timestamp(node.updatedAt, { field: 'product.updatedAt' }),
    published_at: timestamp(node.publishedAt, { field: 'product.publishedAt' }),
    synced_at: new Date().toISOString(),
    // Clearing this restores a record that Shopify returns again after a full
    // sync marked it deleted. Without it the row would stay invisible forever.
    deleted_at: null,
  };
}

export function toVariantRows(node) {
  return (node.variants?.nodes ?? []).map((v) => ({
    shopify_id: text(v.id),
    product_shopify_id: text(node.id),
    title: text(v.title),
    sku: text(v.sku),
    price: money(v.price),
    compare_at_price: money(v.compareAtPrice),
    inventory_quantity: integer(v.inventoryQuantity),
    // Null when Shopify did not return it, never false — see boolean(). A
    // variant that does not track inventory reports quantity 0 forever, and
    // this is the only thing that distinguishes that from a real stockout.
    inventory_tracked: boolean(v.inventoryItem?.tracked),
    position: integer(v.position),
    created_at: timestamp(v.createdAt, { field: 'variant.createdAt' }),
    updated_at: timestamp(v.updatedAt, { field: 'variant.updatedAt' }),
    synced_at: new Date().toISOString(),
    // Clearing this restores a record that Shopify returns again after a full
    // sync marked it deleted. Without it the row would stay invisible forever.
    deleted_at: null,
  }));
}

// ------------------------------------------------------------------ orders --

export function toOrderRow(node) {
  // Prefer the currency the totals are actually denominated in.
  const currency =
    text(node.totalPriceSet?.shopMoney?.currencyCode) ?? text(node.currencyCode) ?? 'USD';

  return {
    shopify_id: text(node.id),
    name: text(node.name),
    order_number: orderNumberFromName(node.name),
    currency,
    subtotal_price: shopAmount(node.subtotalPriceSet),
    total_tax: shopAmount(node.totalTaxSet),
    total_shipping: shopAmount(node.totalShippingPriceSet),
    total_discounts: shopAmount(node.totalDiscountsSet),
    total_price: shopAmount(node.totalPriceSet) ?? 0,
    financial_status: text(node.displayFinancialStatus),
    fulfillment_status: text(node.displayFulfillmentStatus),
    customer_shopify_id: text(node.customer?.id), // opaque id only -- no PII stored
    test: node.test === true,
    created_at: timestamp(node.createdAt, { field: 'order.createdAt', required: true }),
    processed_at: timestamp(node.processedAt, { field: 'order.processedAt' }),
    updated_at: timestamp(node.updatedAt, { field: 'order.updatedAt' }),
    cancelled_at: timestamp(node.cancelledAt, { field: 'order.cancelledAt' }),
    synced_at: new Date().toISOString(),
    // Clearing this restores a record that Shopify returns again after a full
    // sync marked it deleted. Without it the row would stay invisible forever.
    deleted_at: null,
  };
}

export function toLineItemRows(node) {
  return (node.lineItems?.nodes ?? []).map((li) => ({
    shopify_id: text(li.id),
    order_shopify_id: text(node.id),
    product_shopify_id: text(li.product?.id), // null if the product was deleted
    variant_shopify_id: text(li.variant?.id),
    title: text(li.title),
    sku: text(li.sku),
    quantity: integer(li.quantity) ?? 0,
    unit_price: shopAmount(li.originalUnitPriceSet),
    total_discount: shopAmount(li.totalDiscountSet),
    synced_at: new Date().toISOString(),
    // Clearing this restores a record that Shopify returns again after a full
    // sync marked it deleted. Without it the row would stay invisible forever.
    deleted_at: null,
  }));
}

/**
 * Turn a page of raw nodes into the four row sets the sync writes.
 * Rows that fail validation are collected rather than thrown, so one malformed
 * record cannot abort an otherwise good sync -- but they are never silently
 * dropped either; the sync reports them.
 */
export function transformProductPage(nodes) {
  const products = [];
  const variants = [];
  const rejected = [];

  for (const node of nodes) {
    try {
      products.push(toProductRow(node));
      variants.push(...toVariantRows(node));
    } catch (error) {
      rejected.push({ id: node?.id ?? '(unknown)', reason: error.message });
    }
  }
  return { products, variants, rejected };
}

export function transformOrderPage(nodes) {
  const orders = [];
  const lineItems = [];
  const rejected = [];

  for (const node of nodes) {
    try {
      orders.push(toOrderRow(node));
      lineItems.push(...toLineItemRows(node));
    } catch (error) {
      rejected.push({ id: node?.id ?? '(unknown)', reason: error.message });
    }
  }
  return { orders, lineItems, rejected };
}
