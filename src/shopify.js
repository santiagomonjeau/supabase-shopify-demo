/**
 * Shopify Admin GraphQL client.
 *
 * Deliberately dependency-free: the Admin API is a single POST endpoint and
 * Node 22 has fetch built in. Writing it by hand keeps the exact query visible
 * in the repo and means no third-party package ever holds the Admin token.
 *
 * Handles the two things that actually bite in practice:
 *   - cursor pagination (a dev store fits in one page; a real one does not)
 *   - Shopify's cost-based throttling, which returns HTTP 200 with a THROTTLED
 *     error in the body rather than a 429
 */

import { shopifyConfig } from './config.js';

const PAGE_SIZE = 100;
const MAX_RETRIES = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ShopifyError extends Error {
  constructor(message, { status, errors, query } = {}) {
    super(message);
    this.name = 'ShopifyError';
    this.status = status;
    this.errors = errors;
    this.query = query;
  }
}

/**
 * Execute one GraphQL request, retrying on throttling and transient 5xx.
 * Never logs the access token.
 */
export async function graphql(query, variables = {}, cfg = shopifyConfig()) {
  let attempt = 0;

  for (;;) {
    attempt += 1;

    let response;
    try {
      response = await fetch(cfg.graphqlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': cfg.accessToken,
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (cause) {
      if (attempt > MAX_RETRIES) {
        throw new ShopifyError(`Network error reaching ${cfg.domain}: ${cause.message}`);
      }
      await sleep(2 ** attempt * 250);
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      throw new ShopifyError(
        `Shopify rejected the Admin API token (HTTP ${response.status}). ` +
          `Check SHOPIFY_ADMIN_ACCESS_TOKEN, and that the app has read_products and read_orders scopes.`,
        { status: response.status }
      );
    }

    if (response.status === 429 || response.status >= 500) {
      if (attempt > MAX_RETRIES) {
        throw new ShopifyError(`Shopify returned HTTP ${response.status} after ${MAX_RETRIES} retries.`, {
          status: response.status,
        });
      }
      const retryAfter = Number(response.headers.get('Retry-After')) || 2 ** attempt;
      await sleep(retryAfter * 1000);
      continue;
    }

    const body = await response.json().catch(() => null);

    if (!response.ok || !body) {
      throw new ShopifyError(`Unexpected Shopify response (HTTP ${response.status}).`, {
        status: response.status,
      });
    }

    // Cost-based throttling arrives as a 200 with an error in the body.
    const throttled = body.errors?.some((e) => e.extensions?.code === 'THROTTLED');
    if (throttled) {
      if (attempt > MAX_RETRIES) {
        throw new ShopifyError(`Still throttled by Shopify after ${MAX_RETRIES} retries.`);
      }
      const cost = body.extensions?.cost?.throttleStatus;
      const needed = cost ? Math.max(1, (cost.maximumAvailable - cost.currentlyAvailable) / cost.restoreRate) : 2 ** attempt;
      await sleep(needed * 1000);
      continue;
    }

    if (body.errors?.length) {
      const detail = body.errors.map((e) => e.message).join('; ');
      throw new ShopifyError(`Shopify GraphQL error: ${detail}`, { errors: body.errors, query });
    }

    return body.data;
  }
}

/**
 * Walk a cursor-paginated connection to completion, yielding nodes page by page.
 * `pick` pulls the connection object out of the response payload.
 */
async function* paginate(query, variables, pick, cfg) {
  let after = null;

  for (;;) {
    const data = await graphql(query, { ...variables, first: PAGE_SIZE, after }, cfg);
    const connection = pick(data);
    if (!connection) return;

    yield connection.nodes ?? [];

    if (!connection.pageInfo?.hasNextPage) return;
    after = connection.pageInfo.endCursor;
  }
}

const PRODUCTS_QUERY = /* GraphQL */ `
  query SyncProducts($first: Int!, $after: String, $search: String) {
    products(first: $first, after: $after, query: $search, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        handle
        status
        vendor
        productType
        tags
        totalInventory
        createdAt
        updatedAt
        publishedAt
        variants(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            title
            sku
            price
            compareAtPrice
            inventoryQuantity
            position
            createdAt
            updatedAt
            # Whether Shopify counts stock for this variant at all. Without it
            # inventoryQuantity 0 means either "sold out" or "never counted",
            # and nothing downstream can tell the two apart.
            inventoryItem { tracked }
          }
        }
      }
    }
  }
`;

const ORDERS_QUERY = /* GraphQL */ `
  query SyncOrders($first: Int!, $after: String, $search: String) {
    orders(first: $first, after: $after, query: $search, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        test
        currencyCode
        createdAt
        processedAt
        updatedAt
        cancelledAt
        displayFinancialStatus
        displayFulfillmentStatus
        customer { id }
        subtotalPriceSet      { shopMoney { amount currencyCode } }
        totalTaxSet           { shopMoney { amount } }
        totalShippingPriceSet { shopMoney { amount } }
        totalDiscountsSet     { shopMoney { amount } }
        totalPriceSet         { shopMoney { amount currencyCode } }
        lineItems(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            title
            sku
            quantity
            product { id }
            variant { id }
            originalUnitPriceSet { shopMoney { amount } }
            totalDiscountSet     { shopMoney { amount } }
          }
        }
      }
    }
  }
`;

/**
 * Build a Shopify search filter for incremental sync.
 * `since` is an ISO timestamp; null means "everything".
 */
function updatedSince(since) {
  return since ? `updated_at:>='${since}'` : null;
}

// Nested connections cannot be paginated from inside the parent query, so a
// product with more than PAGE_SIZE variants -- or an order with more than
// PAGE_SIZE line items -- comes back truncated with no error at all. Left
// unhandled that is silent data loss, and on orders it means a wrong revenue
// figure that nothing would flag. These queries fetch the remainder.

const PRODUCT_VARIANTS_QUERY = /* GraphQL */ `
  query ProductVariantsPage($id: ID!, $first: Int!, $after: String) {
    product(id: $id) {
      variants(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id title sku price compareAtPrice inventoryQuantity position createdAt updatedAt
          inventoryItem { tracked }
        }
      }
    }
  }
`;

const ORDER_LINE_ITEMS_QUERY = /* GraphQL */ `
  query OrderLineItemsPage($id: ID!, $first: Int!, $after: String) {
    order(id: $id) {
      lineItems(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id title sku quantity
          product { id }
          variant { id }
          originalUnitPriceSet { shopMoney { amount } }
          totalDiscountSet     { shopMoney { amount } }
        }
      }
    }
  }
`;

/**
 * Append the remaining pages of a truncated nested connection, in place.
 * `exec` is injectable so the truncation behaviour can be unit-tested offline.
 */
export async function completeNested(node, key, query, pick, cfg, exec = graphql) {
  const connection = node[key];
  if (!connection?.pageInfo?.hasNextPage) return 0;

  let after = connection.pageInfo.endCursor;
  let added = 0;

  for (;;) {
    const data = await exec(query, { id: node.id, first: PAGE_SIZE, after }, cfg);
    const page = pick(data);
    if (!page) break;

    connection.nodes.push(...(page.nodes ?? []));
    added += page.nodes?.length ?? 0;

    if (!page.pageInfo?.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }

  connection.pageInfo.hasNextPage = false;
  return added;
}

/** Yields pages of raw product nodes, with variant lists completed. */
export async function* fetchProducts({ since = null, cfg = shopifyConfig() } = {}) {
  for await (const page of paginate(PRODUCTS_QUERY, { search: updatedSince(since) }, (d) => d.products, cfg)) {
    for (const product of page) {
      await completeNested(product, 'variants', PRODUCT_VARIANTS_QUERY, (d) => d.product?.variants, cfg);
    }
    yield page;
  }
}

/** Yields pages of raw order nodes, with line-item lists completed. */
export async function* fetchOrders({ since = null, cfg = shopifyConfig() } = {}) {
  for await (const page of paginate(ORDERS_QUERY, { search: updatedSince(since) }, (d) => d.orders, cfg)) {
    for (const order of page) {
      await completeNested(order, 'lineItems', ORDER_LINE_ITEMS_QUERY, (d) => d.order?.lineItems, cfg);
    }
    yield page;
  }
}

/** Cheap connectivity + scope check. Returns the shop name on success. */
export async function verifyConnection(cfg = shopifyConfig()) {
  const data = await graphql(
    /* GraphQL */ `
      query VerifyConnection {
        shop { name myshopifyDomain currencyCode ianaTimezone }
      }
    `,
    {},
    cfg
  );
  return data.shop;
}
