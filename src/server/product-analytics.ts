import { query, type DB, pool } from "./db";
import { periodWindow } from "./reporting";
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

  const conditions = [
    "r.status<>'duplicate'",
    "r.purchased_at IS NOT NULL",
    "r.currency=$1",
  ];
  const values: unknown[] = [currency];
  const add = (condition: string, value: unknown) => {
    values.push(value);
    conditions.push(condition.replace(/\?/g, `$${values.length}`));
  };

  let from: string | null = null;
  let to: string | null = null;

  if (params.get("from") || params.get("to")) {
    if (params.get("from")) {
      from = validDate(params.get("from")!);
      add("r.purchased_at>=?", from);
    }
    if (params.get("to")) {
      to = validDate(params.get("to")!);
      add("r.purchased_at<=?", to);
    }
  } else if (params.get("month")) {
    const months = params.has("months") ? Number(params.get("months")) : 6;
    const window = periodWindow(params.get("month")!, months);
    from = window.from;
    to = window.to;
    add("r.purchased_at>=?", window.from);
    add("r.purchased_at<?", window.to);
  }

  if (params.get("category")) add("ri.category_id=?", params.get("category"));
  if (params.get("retailer")) add("r.retailer=?", params.get("retailer"));

  const search = params.get("search")?.trim();
  if (search) {
    add(
      "(ri.description ILIKE ? OR coalesce(r.merchant,'') ILIKE ?)",
      `%${search.slice(0, 200)}%`,
    );
  }

  const rawSort = (params.get("sort") || "spend") as ProductAnalyticsSort;
  if (!ALLOWED_SORTS.has(rawSort))
    throw new AppError("Choose a valid product sort order.");

  const rawLimit = params.get("limit");
  const limit = rawLimit
    ? Math.min(200, Math.max(1, Math.floor(Number(rawLimit) || 50)))
    : 50;

  return {
    where: conditions.join(" AND "),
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
      ri.position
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
