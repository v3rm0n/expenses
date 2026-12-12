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
  priceValidated?: boolean;
  refundReceipt?: boolean;
};

export type ProductAnalyticsSort = "spend" | "count" | "change";

export type ProductSummary = {
  key: string;
  name: string;
  totalSpend: number;
  purchaseCount: number;
  averagePrice: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  earliestPrice: number | null;
  latestPrice: number | null;
  priceChangePct: number | null;
  priceBasis: PriceBasis | null;
  priceObservations: number;
  firstPurchasedAt: string | null;
  lastPurchasedAt: string | null;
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
  priceBasis: PriceBasis | null;
  priceStatus: "observed" | "adjustment" | "unvalidated" | "unknown-unit";
  category_id: string;
  category_name: string;
  category_color: string;
};

export type RetailerPriceComparison = {
  retailer: string;
  priceBasis: PriceBasis;
  purchaseCount: number;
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

type PriceBasis = "item" | "kg" | "l";

const unitBases: Readonly<Record<string, readonly [PriceBasis, number]>> = {
  tk: ["item", 1],
  pc: ["item", 1],
  pcs: ["item", 1],
  ea: ["item", 1],
  kg: ["kg", 1],
  g: ["kg", 0.001],
  l: ["l", 1],
  ml: ["l", 0.001],
};

function priceObservation(
  row: ProductPurchaseRow,
): Pick<ProductPurchasePoint, "priceStatus" | "priceBasis" | "unitPrice"> {
  const unit = row.unit?.trim().toLowerCase().replace(/\.$/, "") || "";
  const basis = Object.hasOwn(unitBases, unit) ? unitBases[unit] : null;
  const quantity = parseProductQuantity(row.quantity);
  const isPurchase = row.amount > 0 && !row.refundReceipt;
  const price =
    isPurchase && basis && quantity !== null
      ? Math.round(row.amount / (quantity * basis[1]))
      : null;
  if (row.priceValidated !== false && basis && Number.isSafeInteger(price)) {
    return { priceStatus: "observed", priceBasis: basis[0], unitPrice: price };
  }
  const priceStatus: ProductPurchasePoint["priceStatus"] = !isPurchase
    ? "adjustment"
    : row.priceValidated === false
      ? "unvalidated"
      : "unknown-unit";
  return { priceStatus, priceBasis: null, unitPrice: null };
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

function priceStats(prices: number[]) {
  let total = 0;
  let minPrice = prices[0];
  let maxPrice = prices[0];
  for (const price of prices) {
    total += price;
    minPrice = Math.min(minPrice, price);
    maxPrice = Math.max(maxPrice, price);
  }
  return {
    averagePrice: Math.round(total / prices.length),
    minPrice,
    maxPrice,
    earliestPrice: prices[0],
    latestPrice: prices[prices.length - 1],
  };
}

function summarizeGroup(
  key: string,
  groupRows: ProductPurchaseRow[],
): { summary: ProductSummary; points: ProductPurchasePoint[] } {
  const sorted = [...groupRows].sort(compareChronological);
  const points: ProductPurchasePoint[] = sorted.map((row) => {
    return {
      receipt_id: row.receipt_id,
      purchased_at: row.purchased_at,
      merchant: row.merchant,
      retailer: row.retailer,
      description: cleanDisplayName(row.description),
      quantity: row.quantity,
      unit: row.unit,
      amount: row.amount,
      ...priceObservation(row),
      category_id: row.category_id,
      category_name: row.category_name,
      category_color: row.category_color,
    };
  });

  let totalSpend = 0;
  const retailerSet = new Set<string>();
  const categories = new Map<
    string,
    { id: string; name: string; color: string; spend: number; count: number }
  >();

  for (const point of points) {
    totalSpend += point.amount;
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

  const observations = points.flatMap((point) =>
    point.unitPrice === null ? [] : [point.unitPrice],
  );
  const bases = new Set(
    points.flatMap((point) => (point.priceBasis ? [point.priceBasis] : [])),
  );
  const priceBasis = bases.size === 1 ? [...bases][0] : null;
  const stats = priceBasis ? priceStats(observations) : null;
  const purchases = points.filter(
    (point) => point.priceStatus !== "adjustment",
  );

  const summary: ProductSummary = {
    key,
    name: chooseDisplayName(sorted.map(productName)),
    totalSpend,
    purchaseCount: purchases.length,
    averagePrice: stats?.averagePrice ?? null,
    minPrice: stats?.minPrice ?? null,
    maxPrice: stats?.maxPrice ?? null,
    earliestPrice: stats?.earliestPrice ?? null,
    latestPrice: stats?.latestPrice ?? null,
    priceBasis,
    priceObservations: observations.length,
    priceChangePct: stats
      ? computePriceChangePct(
          stats.earliestPrice,
          stats.latestPrice,
          observations.length,
        )
      : null,
    firstPurchasedAt: purchases[0]?.purchased_at ?? null,
    lastPurchasedAt: purchases.at(-1)?.purchased_at ?? null,
    retailers: [...retailerSet].sort((a, b) => a.localeCompare(b)),
    category: {
      id: dominantCategory.id,
      name: dominantCategory.name,
      color: dominantCategory.color,
    },
  };

  return { summary, points };
}

function productName(row: ProductPurchaseRow) {
  return row.amount < 0
    ? row.description.replace(/^(?:allahindlus|soodustus) · /i, "")
    : row.description;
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
    const key = normalizeProductName(productName(row));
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
    (row) => normalizeProductName(productName(row)) === normalizedTarget,
  );
  if (!matched.length) return null;

  const { summary, points } = summarizeGroup(normalizedTarget, matched);

  const byBasis = new Map<PriceBasis, Map<string, number[]>>();
  for (const { retailer, priceBasis, unitPrice } of points) {
    if (priceBasis === null || unitPrice === null) continue;
    const stores = byBasis.get(priceBasis) ?? new Map<string, number[]>();
    const prices = stores.get(retailer) ?? [];
    prices.push(unitPrice);
    stores.set(retailer, prices);
    byBasis.set(priceBasis, stores);
  }

  const retailers: RetailerPriceComparison[] = [...byBasis.entries()]
    .flatMap(([priceBasis, stores]) =>
      [...stores.entries()].map(([retailer, prices]) => {
        const { averagePrice, minPrice, maxPrice, latestPrice } =
          priceStats(prices);
        return {
          retailer,
          priceBasis,
          purchaseCount: prices.length,
          averagePrice,
          minPrice,
          maxPrice,
          latestPrice,
        };
      }),
    )
    .sort(
      (a, b) =>
        a.priceBasis.localeCompare(b.priceBasis) ||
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
