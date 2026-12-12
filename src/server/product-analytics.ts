import { query, type DB, pool } from "./db";
import { periodWindow, receiptItemFilters } from "./reporting";
import { AppError } from "./errors";
import { currencyScale, validDate } from "../lib/money";
import {
  aggregateProducts,
  buildProductDetail,
  type ProductAnalyticsResult,
  type ProductAnalyticsSort,
  type ProductPurchaseRow,
} from "../lib/product-analytics";

const ALLOWED_SORTS = new Set<ProductAnalyticsSort>([
  "spend",
  "count",
  "change",
]);

export function productAnalyticsFilters(params: URLSearchParams) {
  const currency = (params.get("currency") || "EUR").toUpperCase();
  currencyScale(currency);

  const explicitFrom = params.get("from");
  const explicitTo = params.get("to");
  const month = params.get("month");
  const window =
    !explicitFrom && !explicitTo && month
      ? periodWindow(
          month,
          params.has("months") ? Number(params.get("months")) : 6,
        )
      : null;
  const from = explicitFrom ? validDate(explicitFrom) : (window?.from ?? null);
  const to = explicitTo ? validDate(explicitTo) : (window?.to ?? null);
  const itemParams = new URLSearchParams(params);
  itemParams.set("currency", currency);
  const { where, values } = receiptItemFilters(itemParams, window);

  const rawSort = (params.get("sort") || "spend") as ProductAnalyticsSort;
  if (!ALLOWED_SORTS.has(rawSort))
    throw new AppError("Choose a valid product sort order.");

  const rawLimit = params.get("limit");
  const limit = rawLimit
    ? Math.min(200, Math.max(1, Math.floor(Number(rawLimit) || 50)))
    : 50;

  return {
    where: `r.purchased_at IS NOT NULL AND ${where}`,
    values,
    currency,
    from,
    to,
    sort: rawSort,
    limit,
    product: params.get("product")?.trim() || null,
  };
}

export async function productAnalytics(
  params: URLSearchParams,
  db: DB = pool,
): Promise<ProductAnalyticsResult> {
  const { where, values, currency, from, to, sort, limit, product } =
    productAnalyticsFilters(params);

  const rows = await query<ProductPurchaseRow>(
    `SELECT
      r.id AS receipt_id,
      r.purchased_at::text AS purchased_at,
      coalesce(nullif(r.merchant,''), r.filename) AS merchant,
      r.retailer,
      ri.description,
      ri.quantity,
      ri.unit,
      ri.amount,
      ri.category_id,
      c.name AS category_name,
      c.color AS category_color,
      ri.position,
      (r.status IN ('ready','matched') AND r.total IS NOT NULL AND
        r.total=(SELECT sum(all_items.amount) FROM receipt_items all_items WHERE all_items.receipt_id=r.id)
      ) AS "priceValidated",
      coalesce(r.total<0,false) AS "refundReceipt"
    FROM receipt_items ri
    JOIN receipts r ON r.id=ri.receipt_id
    JOIN categories c ON c.id=ri.category_id
    WHERE ${where}
    ORDER BY r.purchased_at ASC, r.id ASC, ri.position ASC`,
    values,
    db,
  );

  const aggregated = aggregateProducts(rows, { sort, limit });
  const detail = product ? buildProductDetail(rows, product) : null;

  return {
    currency,
    from,
    to,
    sort,
    totalItems: aggregated.totalItems,
    totalSpend: aggregated.totalSpend,
    uniqueProducts: aggregated.uniqueProducts,
    products: aggregated.products,
    detail,
  };
}
