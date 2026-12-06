export type ProductPurchaseRow = {
  receipt_id: string;
  purchased_at: string;
  merchant: string;
  retailer: string;
  description: string;
  quantity: string | null;
  unit: string | null;
  amount: number;
  category_id: string;
  category_name: string;
  category_color: string;
  position?: number;
};

export type ProductAnalyticsSort = "spend" | "count" | "change";

export type ProductSummary = {
  key: string;
  name: string;
  totalSpend: number;
  purchaseCount: number;
  averagePrice: number;
  minPrice: number;
  maxPrice: number;
  earliestPrice: number;
  latestPrice: number;
  priceChangePct: number | null;
  firstPurchasedAt: string;
  lastPurchasedAt: string;
  retailers: string[];
  category: {
    id: string;
    name: string;
    color: string;
  };
};

export type ProductPurchasePoint = {
  receipt_id: string;
  purchased_at: string;
  merchant: string;
  retailer: string;
  description: string;
  quantity: string | null;
  unit: string | null;
  amount: number;
  unitPrice: number | null;
  effectivePrice: number;
  category_id: string;
  category_name: string;
  category_color: string;
};

export type RetailerPriceComparison = {
  retailer: string;
  purchaseCount: number;
  totalSpend: number;
  averagePrice: number;
  minPrice: number;
  maxPrice: number;
  latestPrice: number;
};

export type ProductDetail = {
  summary: ProductSummary;
  history: ProductPurchasePoint[];
  retailers: RetailerPriceComparison[];
};

export type ProductAnalyticsResult = {
  currency: string;
  from: string | null;
  to: string | null;
  sort: ProductAnalyticsSort;
  totalItems: number;
  totalSpend: number;
  uniqueProducts: number;
  products: ProductSummary[];
  detail: ProductDetail | null;
};

export function normalizeProductName(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("et")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanDisplayName(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function parseProductQuantity(
  quantity: string | null | undefined,
): number | null {
  if (!quantity) return null;
  const cleaned = quantity.trim().replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function deriveUnitPrice(
  amount: number,
  quantity: string | null | undefined,
): number | null {
  const qty = parseProductQuantity(quantity);
  if (qty === null) return null;
  return Math.round(amount / qty);
}

function isMixedCase(value: string): boolean {
  return value !== value.toLowerCase() && value !== value.toUpperCase();
}

function chooseDisplayName(descriptions: string[]): string {
  const counts = new Map<string, { count: number; lastIndex: number }>();
  descriptions.forEach((raw, index) => {
    const cleaned = cleanDisplayName(raw);
    if (!cleaned) return;
    const entry = counts.get(cleaned);
    if (entry) {
      entry.count += 1;
      entry.lastIndex = index;
    } else {
      counts.set(cleaned, { count: 1, lastIndex: index });
    }
  });
  let best = "";
  let bestCount = -1;
  let bestMixed = false;
  let bestLast = -1;
  for (const [label, meta] of counts) {
    const mixed = isMixedCase(label);
    if (
      meta.count > bestCount ||
      (meta.count === bestCount && mixed && !bestMixed) ||
      (meta.count === bestCount &&
        mixed === bestMixed &&
        meta.lastIndex > bestLast)
    ) {
      best = label;
      bestCount = meta.count;
      bestMixed = mixed;
      bestLast = meta.lastIndex;
    }
  }
  return best;
}

function compareChronological(
  a: ProductPurchaseRow,
  b: ProductPurchaseRow,
): number {
  const dateDiff = a.purchased_at.localeCompare(b.purchased_at);
  if (dateDiff !== 0) return dateDiff;
  const receiptDiff = a.receipt_id.localeCompare(b.receipt_id);
  if (receiptDiff !== 0) return receiptDiff;
  return (a.position ?? 0) - (b.position ?? 0);
}

function computePriceChangePct(
  earliestPrice: number,
  latestPrice: number,
  count: number,
): number | null {
  if (count < 2 || earliestPrice <= 0) return null;
  return (
    Math.round(((latestPrice - earliestPrice) / earliestPrice) * 1000) / 10
  );
}

function summarizeGroup(
  key: string,
  groupRows: ProductPurchaseRow[],
): { summary: ProductSummary; points: ProductPurchasePoint[] } {
  const sorted = [...groupRows].sort(compareChronological);
  const points: ProductPurchasePoint[] = sorted.map((row) => {
    const unitPrice = deriveUnitPrice(row.amount, row.quantity);
    return {
      receipt_id: row.receipt_id,
      purchased_at: row.purchased_at,
      merchant: row.merchant,
      retailer: row.retailer,
      description: cleanDisplayName(row.description),
      quantity: row.quantity,
      unit: row.unit,
      amount: row.amount,
      unitPrice,
      effectivePrice: unitPrice ?? row.amount,
      category_id: row.category_id,
      category_name: row.category_name,
      category_color: row.category_color,
    };
  });

  let totalSpend = 0;
  let priceSum = 0;
  let minPrice = points[0].effectivePrice;
  let maxPrice = points[0].effectivePrice;
  const retailerSet = new Set<string>();
  const categories = new Map<
    string,
    { id: string; name: string; color: string; spend: number; count: number }
  >();

  for (const point of points) {
    totalSpend += point.amount;
    priceSum += point.effectivePrice;
    if (point.effectivePrice < minPrice) minPrice = point.effectivePrice;
    if (point.effectivePrice > maxPrice) maxPrice = point.effectivePrice;
    retailerSet.add(point.retailer);
    const cat = categories.get(point.category_id) || {
      id: point.category_id,
      name: point.category_name,
      color: point.category_color,
      spend: 0,
      count: 0,
    };
    cat.spend += Math.abs(point.amount);
    cat.count += 1;
    categories.set(point.category_id, cat);
  }

  const dominantCategory = [...categories.values()].sort(
    (a, b) =>
      b.spend - a.spend || b.count - a.count || a.id.localeCompare(b.id),
  )[0];

  const earliestPrice = points[0].effectivePrice;
  const latestPrice = points[points.length - 1].effectivePrice;

  const summary: ProductSummary = {
    key,
    name: chooseDisplayName(sorted.map((row) => row.description)),
    totalSpend,
    purchaseCount: points.length,
    averagePrice: Math.round(priceSum / points.length),
    minPrice,
    maxPrice,
    earliestPrice,
    latestPrice,
    priceChangePct: computePriceChangePct(
      earliestPrice,
      latestPrice,
      points.length,
    ),
    firstPurchasedAt: points[0].purchased_at,
    lastPurchasedAt: points[points.length - 1].purchased_at,
    retailers: [...retailerSet].sort((a, b) => a.localeCompare(b)),
    category: {
      id: dominantCategory.id,
      name: dominantCategory.name,
      color: dominantCategory.color,
    },
  };

  return { summary, points };
}

export function aggregateProducts(
  rows: ProductPurchaseRow[],
  options: { sort?: ProductAnalyticsSort; limit?: number } = {},
): {
  products: ProductSummary[];
  totalItems: number;
  totalSpend: number;
  uniqueProducts: number;
} {
  const sort = options.sort ?? "spend";
  const limit = options.limit ?? 50;
  const groups = new Map<string, ProductPurchaseRow[]>();
  let totalItems = 0;
  let totalSpend = 0;

  for (const row of rows) {
    const key = normalizeProductName(row.description);
    if (!key) continue;
    totalItems += 1;
    totalSpend += row.amount;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const summaries: ProductSummary[] = [];
  for (const [key, groupRows] of groups) {
    summaries.push(summarizeGroup(key, groupRows).summary);
  }

  summaries.sort((a, b) => {
    if (sort === "count") {
      return (
        b.purchaseCount - a.purchaseCount ||
        b.totalSpend - a.totalSpend ||
        a.name.localeCompare(b.name)
      );
    }
    if (sort === "change") {
      const aChange = a.priceChangePct ?? -Infinity;
      const bChange = b.priceChangePct ?? -Infinity;
      return (
        bChange - aChange ||
        b.totalSpend - a.totalSpend ||
        a.name.localeCompare(b.name)
      );
    }
    return (
      b.totalSpend - a.totalSpend ||
      b.purchaseCount - a.purchaseCount ||
      a.name.localeCompare(b.name)
    );
  });

  return {
    products: limit > 0 ? summaries.slice(0, limit) : summaries,
    totalItems,
    totalSpend,
    uniqueProducts: summaries.length,
  };
}

export function buildProductDetail(
  rows: ProductPurchaseRow[],
  productKey: string,
): ProductDetail | null {
  const normalizedTarget = normalizeProductName(productKey);
  if (!normalizedTarget) return null;
  const matched = rows.filter(
    (row) => normalizeProductName(row.description) === normalizedTarget,
  );
  if (!matched.length) return null;

  const { summary, points } = summarizeGroup(normalizedTarget, matched);

  const byRetailer = new Map<string, ProductPurchasePoint[]>();
  for (const point of points) {
    const list = byRetailer.get(point.retailer);
    if (list) list.push(point);
    else byRetailer.set(point.retailer, [point]);
  }

  const retailers: RetailerPriceComparison[] = [...byRetailer.entries()]
    .map(([retailer, list]) => {
      let spend = 0;
      let priceSum = 0;
      let minPrice = list[0].effectivePrice;
      let maxPrice = list[0].effectivePrice;
      for (const item of list) {
        spend += item.amount;
        priceSum += item.effectivePrice;
        if (item.effectivePrice < minPrice) minPrice = item.effectivePrice;
        if (item.effectivePrice > maxPrice) maxPrice = item.effectivePrice;
      }
      return {
        retailer,
        purchaseCount: list.length,
        totalSpend: spend,
        averagePrice: Math.round(priceSum / list.length),
        minPrice,
        maxPrice,
        latestPrice: list[list.length - 1].effectivePrice,
      };
    })
    .sort(
      (a, b) =>
        a.averagePrice - b.averagePrice ||
        b.purchaseCount - a.purchaseCount ||
        a.retailer.localeCompare(b.retailer),
    );

  return {
    summary,
    history: points,
    retailers,
  };
}
