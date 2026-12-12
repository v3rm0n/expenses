import { describe, expect, it } from "vitest";
import {
  aggregateProducts,
  buildProductDetail,
  cleanDisplayName,
  deriveUnitPrice,
  normalizeProductName,
  parseProductQuantity,
  type ProductPurchaseRow,
} from "../../src/lib/product-analytics";
import { receiptFilters, transactionFilters } from "../../src/server/reporting";
import { productAnalyticsFilters } from "../../src/server/product-analytics";

const sampleRows: ProductPurchaseRow[] = [
  {
    receipt_id: "00000000-0000-4000-8000-000000000001",
    purchased_at: "2026-01-10",
    merchant: "North Market",
    retailer: "rimi",
    description: "ORGANIC OAT MILK 1L",
    quantity: "1",
    unit: "pcs",
    amount: 200,
    category_id: "groceries",
    category_name: "Groceries",
    category_color: "#447a5d",
    position: 0,
  },
  {
    receipt_id: "00000000-0000-4000-8000-000000000002",
    purchased_at: "2026-02-14",
    merchant: "Central Coop",
    retailer: "coop",
    description: "  Organic  Oat Milk 1L ",
    quantity: "2",
    unit: "pcs",
    amount: 440,
    category_id: "groceries",
    category_name: "Groceries",
    category_color: "#447a5d",
    position: 1,
  },
  {
    receipt_id: "00000000-0000-4000-8000-000000000003",
    purchased_at: "2026-03-20",
    merchant: "North Market",
    retailer: "rimi",
    description: "Organic Oat Milk 1L",
    quantity: "1",
    unit: "pcs",
    amount: 250,
    category_id: "groceries",
    category_name: "Groceries",
    category_color: "#447a5d",
    position: 0,
  },
  {
    receipt_id: "00000000-0000-4000-8000-000000000003",
    purchased_at: "2026-03-20",
    merchant: "North Market",
    retailer: "rimi",
    description: "Sourdough Bread",
    quantity: null,
    unit: null,
    amount: 350,
    category_id: "groceries",
    category_name: "Groceries",
    category_color: "#447a5d",
    position: 1,
  },
  {
    receipt_id: "00000000-0000-4000-8000-000000000004",
    purchased_at: "2026-03-25",
    merchant: "Corner Bakery",
    retailer: "lidl",
    description: "Arabica Coffee Beans",
    quantity: "0.5",
    unit: "kg",
    amount: 900,
    category_id: "groceries",
    category_name: "Groceries",
    category_color: "#447a5d",
    position: 0,
  },
];

describe("product name and quantity helpers", () => {
  it("normalizes names case-insensitively and collapses whitespace", () => {
    expect(normalizeProductName("  Organic\t\nOat   Milk 1L ")).toBe(
      "organic oat milk 1l",
    );
    expect(cleanDisplayName("  Organic   Oat\tMilk 1L ")).toBe(
      "Organic Oat Milk 1L",
    );
  });

  it("parses valid positive quantities and derives integer unit prices", () => {
    expect(parseProductQuantity("2")).toBe(2);
    expect(parseProductQuantity("1,25")).toBe(1.25);
    expect(parseProductQuantity("0")).toBeNull();
    expect(parseProductQuantity("-1")).toBeNull();
    expect(parseProductQuantity("2x")).toBeNull();
    expect(parseProductQuantity(null)).toBeNull();

    expect(deriveUnitPrice(440, "2")).toBe(220);
    expect(deriveUnitPrice(900, "0.5")).toBe(1800);
    expect(deriveUnitPrice(100, "3")).toBe(33);
    expect(deriveUnitPrice(350, null)).toBeNull();
  });
});

describe("aggregateProducts and buildProductDetail", () => {
  it("aggregates normalized products with integer minor units and readable display names", () => {
    const result = aggregateProducts(sampleRows);
    expect(result.totalItems).toBe(5);
    expect(result.totalSpend).toBe(200 + 440 + 250 + 350 + 900);
    expect(result.uniqueProducts).toBe(3);

    // Default sort is by totalSpend descending: Coffee (900), Oat Milk (890), Bread (350)
    expect(result.products.map((p) => [p.name, p.totalSpend])).toEqual([
      ["Arabica Coffee Beans", 900],
      ["Organic Oat Milk 1L", 890],
      ["Sourdough Bread", 350],
    ]);

    const oatMilk = result.products[1];
    expect(oatMilk).toMatchObject({
      key: "organic oat milk 1l",
      name: "Organic Oat Milk 1L",
      totalSpend: 890,
      purchaseCount: 3,
      // Effective unit prices: 200, 220 (440/2), 250 -> avg 223.33 -> 223
      averagePrice: 223,
      minPrice: 200,
      maxPrice: 250,
      earliestPrice: 200,
      latestPrice: 250,
      priceChangePct: 25,
      firstPurchasedAt: "2026-01-10",
      lastPurchasedAt: "2026-03-20",
      retailers: ["coop", "rimi"],
      category: { id: "groceries", name: "Groceries", color: "#447a5d" },
    });

    // Single-purchase item has null priceChangePct
    const bread = result.products[2];
    expect(bread.priceChangePct).toBeNull();
    expect(bread.averagePrice).toBeNull();
  });

  it("supports sorting by purchase count and price change and honors limit", () => {
    const byCount = aggregateProducts(sampleRows, { sort: "count", limit: 2 });
    expect(byCount.products).toHaveLength(2);
    expect(byCount.products[0].key).toBe("organic oat milk 1l");

    const byChange = aggregateProducts(sampleRows, { sort: "change" });
    expect(byChange.products[0].key).toBe("organic oat milk 1l");
    expect(byChange.products[0].priceChangePct).toBe(25);
  });

  it("builds chronological price history and per-retailer comparison", () => {
    // Pass rows out of chronological order to verify deterministic sorting
    const detail = buildProductDetail(
      [...sampleRows].reverse(),
      "ORGANIC OAT MILK 1L",
    );
    expect(detail).not.toBeNull();
    expect(detail!.history.map((h) => h.purchased_at)).toEqual([
      "2026-01-10",
      "2026-02-14",
      "2026-03-20",
    ]);
    expect(detail!.history.map((h) => h.unitPrice)).toEqual([200, 220, 250]);

    // Coop avg is 220, Rimi avg is (200+250)/2 = 225 -> Coop sorted first
    expect(detail!.retailers).toEqual([
      {
        retailer: "coop",
        purchaseCount: 1,
        priceBasis: "item",
        averagePrice: 220,
        minPrice: 220,
        maxPrice: 220,
        latestPrice: 220,
      },
      {
        retailer: "rimi",
        purchaseCount: 2,
        priceBasis: "item",
        averagePrice: 225,
        minPrice: 200,
        maxPrice: 250,
        latestPrice: 250,
      },
    ]);

    expect(buildProductDetail(sampleRows, "nonexistent")).toBeNull();
  });
});

it("keeps refunds and discounts in net spend but out of purchases and prices", () => {
  const tea = { ...sampleRows[0], description: "Tea", amount: 200 };
  const rows = [
    tea,
    { ...tea, purchased_at: "2026-02-01", amount: -200, refundReceipt: true },
    { ...tea, description: "Soodustus · Tea", amount: -30 },
    {
      ...tea,
      description: "Refund adjustment",
      amount: 10,
      refundReceipt: true,
    },
  ];
  const result = aggregateProducts(rows);
  expect(result.totalSpend).toBe(-20);
  expect(result.products.find((row) => row.key === "tea")).toMatchObject({
    purchaseCount: 1,
    totalSpend: -30,
    averagePrice: 200,
    priceChangePct: null,
  });
  const detail = buildProductDetail(rows, "Tea")!;
  expect(detail.history.map((point) => point.unitPrice)).toEqual([
    200,
    null,
    null,
  ]);
  expect(detail.retailers[0]).toMatchObject({
    purchaseCount: 1,
    latestPrice: 200,
  });
});

it("normalizes equivalent weight units while keeping counts, unknown units, and unvalidated prices apart", () => {
  const tea = { ...sampleRows[0], description: "Tea" };
  const detail = buildProductDetail(
    [
      { ...tea, quantity: "500", unit: "g", amount: 300 },
      { ...tea, quantity: "1", unit: "kg", amount: 550, retailer: "coop" },
      { ...tea, quantity: "1", unit: "tk", amount: 400 },
      { ...tea, quantity: null, unit: "pcs", amount: 700 },
      { ...tea, quantity: "1", unit: null, amount: 15 },
      { ...tea, amount: 1, priceValidated: false },
    ],
    "tea",
  )!;
  expect(detail.summary).toMatchObject({
    purchaseCount: 6,
    priceObservations: 3,
    averagePrice: null,
    priceChangePct: null,
  });
  expect(detail.history.map((point) => point.priceStatus)).toEqual([
    "observed",
    "observed",
    "observed",
    "unknown-unit",
    "unknown-unit",
    "unvalidated",
  ]);
  expect(
    detail.retailers.map((store) => [
      store.retailer,
      store.priceBasis,
      store.averagePrice,
    ]),
  ).toEqual([
    ["rimi", "item", 400],
    ["coop", "kg", 550],
    ["rimi", "kg", 600],
  ]);
});

describe("receiptFilters SQL builder", () => {
  it("builds dynamic parameter indices for retailer, status, date range, search, and review", () => {
    const params = new URLSearchParams({
      retailer: "rimi",
      status: "matched",
      from: "2026-01-01",
      to: "2026-03-31",
      search: "oat milk",
      review: "true",
    });
    const { where, values } = receiptFilters(params);
    expect(where).toContain("r.status<>'duplicate'");
    expect(where).toContain("r.retailer=$1");
    expect(where).toContain("r.status=$2");
    expect(where).toContain("r.purchased_at>=$3");
    expect(where).toContain("r.purchased_at<=$4");
    expect(where).toContain(
      "EXISTS(SELECT 1 FROM receipt_items ri WHERE ri.receipt_id=r.id AND ri.description ILIKE $5)",
    );
    expect(values).toEqual([
      "rimi",
      "matched",
      "2026-01-01",
      "2026-03-31",
      "%oat milk%",
    ]);
  });

  it("validates status and dates and ignores whitespace-only search", () => {
    const emptySearch = receiptFilters(new URLSearchParams({ search: "   " }));
    expect(emptySearch.values).toEqual([]);
    expect(emptySearch.where).toBe("r.status<>'duplicate'");

    expect(() =>
      receiptFilters(new URLSearchParams({ status: "duplicate" })),
    ).toThrow("Choose a valid receipt status.");
    expect(() =>
      receiptFilters(new URLSearchParams({ from: "2026-02-31" })),
    ).toThrow();
    expect(() =>
      receiptFilters(new URLSearchParams({ to: "not-a-date" })),
    ).toThrow();
  });

  it("parameterizes SQL-like search input safely and caps length at 200 chars", () => {
    const payload = `'; DROP TABLE receipts; -- ${"x".repeat(250)}`;
    const { where, values } = receiptFilters(
      new URLSearchParams({ search: payload }),
    );
    expect(where).not.toContain("DROP TABLE");
    expect(values).toHaveLength(1);
    expect(String(values[0]).length).toBe(202); // % + 200 chars + %
  });
});

describe("transactionFilters line-item search", () => {
  it("matches linked receipt line items when search is provided", () => {
    const { where, values } = transactionFilters(
      new URLSearchParams({ currency: "EUR", search: "sourdough" }),
    );
    expect(where).toContain("t.currency=$1");
    expect(where).toContain(
      "EXISTS(SELECT 1 FROM receipt_payments rp JOIN receipt_items ri ON ri.receipt_id=rp.receipt_id WHERE rp.transaction_id=t.id AND ri.description ILIKE $2)",
    );
    expect(values).toEqual(["EUR", "%sourdough%"]);
  });
});

describe("productAnalyticsFilters SQL builder", () => {
  it("supports explicit from/to range as well as month+months window", () => {
    const range = productAnalyticsFilters(
      new URLSearchParams({
        currency: "eur",
        from: "2026-01-01",
        to: "2026-02-28",
        category: "groceries",
        retailer: "coop",
        search: "milk",
        sort: "count",
        limit: "25",
      }),
    );
    expect(range.currency).toBe("EUR");
    expect(range.sort).toBe("count");
    expect(range.limit).toBe(25);
    expect(range.where).toContain("r.status<>'duplicate'");
    expect(range.where).toContain("r.currency=$1");
    expect(range.where).toContain("r.purchased_at>=$2");
    expect(range.where).toContain("r.purchased_at<=$3");
    expect(range.where).toContain("ri.category_id=$4");
    expect(range.where).toContain("r.retailer=$5");
    expect(range.where).toContain(
      "(ri.description ILIKE $6 OR coalesce(r.merchant,'') ILIKE $6)",
    );
    expect(range.values).toEqual([
      "EUR",
      "2026-01-01",
      "2026-02-28",
      "groceries",
      "coop",
      "%milk%",
    ]);

    const windowed = productAnalyticsFilters(
      new URLSearchParams({
        currency: "EUR",
        month: "2026-06",
        months: "3",
      }),
    );
    expect(windowed.from).toBe("2026-04-01");
    expect(windowed.to).toBe("2026-07-01");
    expect(windowed.values).toEqual(["EUR", "2026-04-01", "2026-07-01"]);
  });

  it("rejects invalid sort, currency, or month window", () => {
    expect(() =>
      productAnalyticsFilters(new URLSearchParams({ sort: "invalid" })),
    ).toThrow("Choose a valid product sort order.");
    expect(() =>
      productAnalyticsFilters(
        new URLSearchParams({ month: "2026-06", months: "25" }),
      ),
    ).toThrow("Choose a period from 1 to 24 months.");
  });
});
