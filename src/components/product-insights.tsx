"use client";

import { Fragment, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Search,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  useData,
  updateQuery,
  Loading,
  ErrorMessage,
  Empty,
  Badge,
  SectionTitle,
  shortDate,
  type AppContext,
} from "./ui";
import { formatMoney } from "../lib/money";
import type {
  ProductAnalyticsResult,
  ProductAnalyticsSort,
} from "../lib/product-analytics";

export const RETAILER_OPTIONS: Array<[string, string]> = [
  ["rimi", "Rimi"],
  ["partnerkaart", "Partnerkaart"],
  ["coop", "Coop"],
  ["maxima", "Maxima"],
  ["lidl", "Lidl"],
  ["wolt", "Wolt"],
  ["amazon", "Amazon.de"],
  ["unknown", "Other"],
];

export function retailerLabel(retailer: string): string {
  return (
    RETAILER_OPTIONS.find(([value]) => value === retailer)?.[1] || retailer
  );
}

function formatPriceChange(pct: number | null): string | null {
  if (pct === null) return null;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

export function ProductInsightsPanel({
  context: ctx,
}: {
  context: AppContext;
}) {
  const searchParams = useSearchParams();
  const search = searchParams.get("search") || "";
  const category = searchParams.get("category") || "";
  const retailer = searchParams.get("retailer") || "";
  const period = searchParams.get("months") || "6";
  const sort = (searchParams.get("sort") || "spend") as ProductAnalyticsSort;
  const selectedProduct = searchParams.get("product") || "";
  const [filtersOpen, setFiltersOpen] = useState(false);

  const setFilter = (key: string, value: string) =>
    updateQuery({ [key]: value, product: "" });

  const params = new URLSearchParams({
    currency: ctx.currency,
    sort,
    ...(period !== "all" ? { month: ctx.month, months: period } : {}),
    ...(search ? { search } : {}),
    ...(category ? { category } : {}),
    ...(retailer ? { retailer } : {}),
    ...(selectedProduct ? { product: selectedProduct } : {}),
  });

  const { data, error, loading } = useData<ProductAnalyticsResult>(
    `product-analytics?${params}`,
    ctx.revision,
  );

  const activeFilters = [
    {
      key: "category",
      value: category,
      label:
        ctx.state.categories.find((c) => c.id === category)?.name || category,
    },
    {
      key: "retailer",
      value: retailer,
      label: retailerLabel(retailer),
    },
  ].filter((filter) => filter.value);

  const clearFilters = () =>
    updateQuery({ category: "", retailer: "", search: "", product: "" });

  const returnTo = `/receipts?${searchParams.toString()}`;
  const fmt = (value: number | null) =>
    value === null ? "—" : formatMoney(value, ctx.currency);
  const unitPrice = (value: number | null, basis: string | null) =>
    value === null ? "—" : `${fmt(value)} / ${basis}`;

  return (
    <section className="panel">
      <SectionTitle
        title="Product insights"
        description="Net spend includes receipt adjustments. Prices use comparable quantities from validated receipts."
      />
      <div className="transaction-search">
        <label className="search-field">
          <Search size={17} />
          <input
            aria-label="Search products"
            placeholder="Search product or merchant…"
            value={search}
            onChange={(e) => setFilter("search", e.target.value)}
          />
        </label>
        <button
          className={`button secondary mobile-filter-toggle ${activeFilters.length ? "has-filters" : ""}`}
          aria-expanded={filtersOpen}
          aria-controls="product-insight-filters"
          onClick={() => setFiltersOpen((value) => !value)}
        >
          <SlidersHorizontal size={18} /> Filters
          {activeFilters.length > 0 && (
            <span className="filter-count">{activeFilters.length}</span>
          )}
        </button>
      </div>
      <div
        id="product-insight-filters"
        className={`transaction-filter-fields ${filtersOpen ? "open" : ""}`}
      >
        <div className="filters">
          <label className="transaction-filter-label">
            <span>Period</span>
            <select
              aria-label="Product period"
              value={period}
              onChange={(e) => setFilter("months", e.target.value)}
            >
              <option value="1">Selected month</option>
              <option value="3">Last 3 months</option>
              <option value="6">Last 6 months</option>
              <option value="12">Last 12 months</option>
              <option value="all">All history</option>
            </select>
          </label>
          <label className="transaction-filter-label">
            <span>Category</span>
            <select
              aria-label="Product category"
              value={category}
              onChange={(e) => setFilter("category", e.target.value)}
            >
              <option value="">All categories</option>
              {ctx.state.categories
                .filter((c) => !["investments", "pension"].includes(c.id))
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="transaction-filter-label">
            <span>Retailer</span>
            <select
              aria-label="Product retailer"
              value={retailer}
              onChange={(e) => setFilter("retailer", e.target.value)}
            >
              <option value="">All retailers</option>
              {RETAILER_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="transaction-filter-label">
            <span>Sort by</span>
            <select
              aria-label="Sort products"
              value={sort}
              onChange={(e) => updateQuery({ sort: e.target.value })}
            >
              <option value="spend">Highest spend</option>
              <option value="count">Most purchased</option>
              <option value="change">Largest price increase</option>
            </select>
          </label>
        </div>
        <div className="mobile-filter-footer">
          <button
            className="text-link"
            disabled={!activeFilters.length && !search}
            onClick={clearFilters}
          >
            Clear filters
          </button>
          <button
            className="button primary"
            onClick={() => setFiltersOpen(false)}
          >
            Show results
          </button>
        </div>
      </div>
      {activeFilters.length > 0 && (
        <div
          className="active-transaction-filters"
          aria-label="Active product filters"
        >
          {activeFilters.map((filter) => (
            <button
              key={filter.key}
              aria-label={`Remove ${filter.key} filter`}
              onClick={() => setFilter(filter.key, "")}
            >
              <span>
                {filter.key === "category" ? "Category" : "Retailer"}:{" "}
                {filter.label}
              </span>
              <X size={14} />
            </button>
          ))}
          <button onClick={clearFilters}>Clear all</button>
        </div>
      )}
      <ErrorMessage message={error} />
      {data && (
        <div className="detail-facts product-summary-facts">
          <div>
            <span>Unique products</span>
            <strong>{data.uniqueProducts}</strong>
          </div>
          <div>
            <span>Line items</span>
            <strong>{data.totalItems}</strong>
          </div>
          <div>
            <span>Net itemized spend</span>
            <strong>{fmt(data.totalSpend)}</strong>
          </div>
        </div>
      )}
      {!data && loading ? (
        <Loading />
      ) : data?.products.length ? (
        <div className="table-wrap product-insights-table">
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th className="right">Purchases</th>
                <th className="right">Avg price</th>
                <th className="right">Min – Max</th>
                <th className="right">Latest</th>
                <th className="right">Total spend</th>
              </tr>
            </thead>
            <tbody>
              {data.products.map((product) => {
                const expanded = selectedProduct === product.key;
                const changeText = formatPriceChange(product.priceChangePct);
                const detail =
                  expanded && data.detail?.summary.key === product.key
                    ? data.detail
                    : null;
                return (
                  <Fragment key={product.key}>
                    <tr className={expanded ? "product-row-expanded" : ""}>
                      <td>
                        <button
                          className="product-expand-button"
                          aria-expanded={expanded}
                          onClick={() =>
                            updateQuery({
                              product: expanded ? "" : product.key,
                            })
                          }
                        >
                          <span className="product-expand-icon">
                            {expanded ? (
                              <ChevronUp size={16} />
                            ) : (
                              <ChevronDown size={16} />
                            )}
                          </span>
                          <span className="product-name-cell">
                            <strong>{product.name}</strong>
                            <span className="product-meta-row">
                              <Badge>
                                <i
                                  style={{ background: product.category.color }}
                                />
                                {product.category.name}
                              </Badge>
                              <small>
                                {product.retailers
                                  .map(retailerLabel)
                                  .join(", ")}
                              </small>
                            </span>
                          </span>
                        </button>
                      </td>
                      <td className="right nowrap">{product.purchaseCount}</td>
                      <td className="right amount nowrap">
                        {unitPrice(product.averagePrice, product.priceBasis)}
                      </td>
                      <td className="right amount nowrap muted">
                        {product.minPrice === product.maxPrice
                          ? fmt(product.minPrice)
                          : `${fmt(product.minPrice)} – ${fmt(product.maxPrice)}`}
                      </td>
                      <td className="right nowrap">
                        <span className="amount">
                          {fmt(product.latestPrice)}
                        </span>
                        {changeText && (
                          <div>
                            <Badge
                              variant={
                                (product.priceChangePct || 0) > 0
                                  ? "warning"
                                  : (product.priceChangePct || 0) < 0
                                    ? "success"
                                    : "neutral"
                              }
                            >
                              {changeText}
                            </Badge>
                          </div>
                        )}
                      </td>
                      <td className="right amount nowrap">
                        <strong>{fmt(product.totalSpend)}</strong>
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="product-detail-row">
                        <td colSpan={6}>
                          {!detail ? (
                            <Loading />
                          ) : (
                            <div className="product-detail-panel">
                              {detail.retailers.length > 0 && (
                                <div className="product-detail-section">
                                  <h3>Store comparison by unit</h3>
                                  <div className="product-retailer-grid">
                                    {detail.retailers.map((store) => (
                                      <div
                                        key={`${store.retailer}-${store.priceBasis}`}
                                        className="product-retailer-card"
                                      >
                                        <div className="product-retailer-head">
                                          <strong>
                                            {retailerLabel(store.retailer)}
                                          </strong>
                                          <Badge>Per {store.priceBasis}</Badge>
                                        </div>
                                        <div className="product-retailer-stats">
                                          <span>
                                            Avg{" "}
                                            <strong>
                                              {fmt(store.averagePrice)}
                                            </strong>
                                          </span>
                                          <span>
                                            Latest{" "}
                                            <strong>
                                              {fmt(store.latestPrice)}
                                            </strong>
                                          </span>
                                          <small>
                                            {store.purchaseCount}{" "}
                                            {store.purchaseCount === 1
                                              ? "purchase"
                                              : "purchases"}{" "}
                                            · Range {fmt(store.minPrice)} –{" "}
                                            {fmt(store.maxPrice)}
                                          </small>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                              <div className="product-detail-section">
                                <h3>Price history</h3>
                                <div className="table-wrap">
                                  <table className="product-history-table">
                                    <thead>
                                      <tr>
                                        <th>Date</th>
                                        <th>Merchant</th>
                                        <th>Quantity</th>
                                        <th className="right">Unit price</th>
                                        <th className="right">Line total</th>
                                        <th className="right">Receipt</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {[...detail.history]
                                        .reverse()
                                        .map((point, idx) => (
                                          <tr
                                            key={`${point.receipt_id}-${idx}`}
                                          >
                                            <td className="nowrap">
                                              {shortDate(point.purchased_at)}
                                            </td>
                                            <td>
                                              <strong>{point.merchant}</strong>
                                              <small>
                                                {retailerLabel(point.retailer)}
                                              </small>
                                            </td>
                                            <td className="nowrap muted">
                                              {point.quantity
                                                ? `${point.quantity}${point.unit ? ` ${point.unit}` : ""}`
                                                : "—"}
                                            </td>
                                            <td className="right amount nowrap">
                                              {point.unitPrice !== null
                                                ? unitPrice(
                                                    point.unitPrice,
                                                    point.priceBasis,
                                                  )
                                                : point.priceStatus ===
                                                    "adjustment"
                                                  ? "Adjustment"
                                                  : point.priceStatus ===
                                                      "unvalidated"
                                                    ? "Unvalidated receipt"
                                                    : "Unknown quantity or unit"}
                                            </td>
                                            <td className="right amount nowrap">
                                              {fmt(point.amount)}
                                            </td>
                                            <td className="right nowrap">
                                              <button
                                                className="text-link"
                                                onClick={() =>
                                                  ctx.navigate(
                                                    `/receipts/${point.receipt_id}?returnTo=${encodeURIComponent(returnTo)}`,
                                                  )
                                                }
                                              >
                                                Open
                                                <ExternalLink size={13} />
                                              </button>
                                            </td>
                                          </tr>
                                        ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty
          title="No itemized products found"
          text="Import itemized receipts or adjust the period, category, or search filters."
        />
      )}
    </section>
  );
}
