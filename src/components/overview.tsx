"use client";
import { useId, useState, type KeyboardEvent } from "react";
import {
  ArrowUpRight,
  ArrowDownLeft,
  WalletCards,
  CalendarDays,
  Landmark,
} from "lucide-react";
import { amountFormatter } from "../lib/amount-display";
import { currencyScale, formatMoney } from "../lib/money";
import { monthLabel } from "../lib/dates";
import {
  analysisBreakdown,
  budgetHistorySummary,
  cumulativeCashFlow,
  earnSpendSummary,
  completeCoverage,
  type MonthCoverage,
  merchantProfile,
  transactionsDrillThroughUrl,
  trendBaseline,
  yoyComparison,
  type DeltaMetric,
  type SpendingAnalysis,
  type MonthlyTotals,
} from "../lib/spending-analysis";
import {
  useData,
  Loading,
  ErrorMessage,
  Empty,
  SectionTitle,
  TextLink,
  type AppContext,
} from "./ui";

const activate = (event: KeyboardEvent<SVGGElement>, action: () => void) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
};

export function PeriodOverview({
  context: ctx,
  months,
}: {
  context: AppContext;
  months: number;
}) {
  const { data, error, loading } = useData<SpendingAnalysis>(
    `spending-analysis?month=${ctx.month}&currency=${ctx.currency}&months=${months}`,
    ctx.revision,
    30000,
  );
  const [selectedMonth, setSelectedMonth] = useState("");
  const [category, setCategory] = useState("");
  const [merchant, setMerchant] = useState<string | null>(null);
  const [merchantLimit, setMerchantLimit] = useState(10);
  const [compareYoY, setCompareYoY] = useState(false);
  if (!data)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  const totals = earnSpendSummary(data.months);
  const percentages = ctx.showPercentages ?? false;
  const base = data.months.reduce(
    (sum, point) => sum + Math.max(0, point.spending),
    0,
  );
  const fmt = amountFormatter(ctx.currency, percentages, base);
  const allCategories = analysisBreakdown(data).categories;
  const breakdown = analysisBreakdown(data, selectedMonth, category);
  const selectedCategory = allCategories.find((row) => row.id === category);
  const categoryName = selectedCategory?.name || "All categories";
  const periodLabel = selectedMonth
    ? monthLabel(selectedMonth)
    : months === 1
      ? "Entire month"
      : `All ${months} months`;
  const selectMonth = (value: string) => {
    setSelectedMonth(value === selectedMonth ? "" : value);
    setMerchant(null);
  };
  const selectCategory = (value: string) => {
    setCategory(value === category ? "" : value);
    setMerchant(null);
  };
  const merchantRows = breakdown.merchants;
  const selectedMerchant = merchantRows.find(
    (row) => row.merchant === merchant,
  );
  const selectedMerchantProfile = selectedMerchant
    ? merchantProfile(data, selectedMerchant.merchant, selectedMonth, category)
    : null;
  const merchantMax = Math.max(
    ...merchantRows.map((row) => Math.abs(row.amount)),
    1,
  );
  const yoy = yoyComparison(
    {
      spending: totals.spending,
      income: totals.income,
      netCashFlow: totals.afterContributions,
      categories: allCategories.map((row) => ({
        id: row.id,
        amount: row.amount,
      })),
    },
    data.previousYear,
  );
  const monthlyAverageYoY: DeltaMetric | null =
    yoy.hasPriorData && data.previousYear
      ? (() => {
          const currentAvg = Math.round(totals.spending / months);
          const priorAvg = Math.round(data.previousYear.spending / months);
          const delta = currentAvg - priorAvg;
          return {
            current: currentAvg,
            prior: priorAvg,
            delta,
            percent: priorAvg > 0 ? (delta / priorAvg) * 100 : null,
          };
        })()
      : null;
  const priorSelectedMonth = selectedMonth
    ? `${Number(selectedMonth.slice(0, 4)) - 1}${selectedMonth.slice(4)}`
    : "";
  const categoryYoY = (() => {
    if (!compareYoY) return new Map<string, DeltaMetric>();
    if (!selectedMonth) return yoy.categories;
    if (!data.previousYear?.monthlyCategories)
      return new Map<string, DeltaMetric>();
    const priorMonthCategories = data.previousYear.monthlyCategories.filter(
      (row) => row.month === priorSelectedMonth,
    );
    return yoyComparison(
      {
        spending: 0,
        income: 0,
        netCashFlow: 0,
        categories: breakdown.categories.map((row) => ({
          id: row.id,
          amount: row.amount,
        })),
      },
      {
        spending: 0,
        income: 0,
        netCashFlow: 0,
        comparable:
          completeCoverage(
            data.coverage.filter((row) => row.month === selectedMonth),
          ) &&
          completeCoverage(
            data.previousYear.coverage.filter(
              (row) => row.month === priorSelectedMonth,
            ),
          ),
        categories: priorMonthCategories.map((row) => ({
          id: row.id,
          amount: row.amount,
        })),
      },
    ).categories;
  })();
  const budgetHistory = budgetHistorySummary(
    data.months,
    data.categories,
    data.budgets ?? [],
    ctx.state.categories,
  );
  const periodTransactionsUrl = transactionsDrillThroughUrl({
    from: data.from,
    to: data.to,
    currency: ctx.currency,
    selectedMonth,
    category,
  });
  const positiveCategories = breakdown.categories.filter(
    (row) => row.amount > 0,
  );
  const positiveTotal = positiveCategories.reduce(
    (sum, row) => sum + row.amount,
    0,
  );
  const breakdownTotal = breakdown.categories.reduce(
    (sum, row) => sum + row.amount,
    0,
  );
  let offset = 0;
  const segments = positiveCategories.map((row) => {
    const span = (row.amount / positiveTotal) * 100;
    const segment = { ...row, span, offset };
    offset += span;
    return segment;
  });
  return (
    <div className="view-stack analysis-view">
      <ErrorMessage message={error} />
      {percentages && (
        <p className="muted small" role="status">
          Amounts are percentages of the period’s positive monthly net spending.
          The same base applies to charts and filtered breakdowns. — means no
          positive base is available.
        </p>
      )}
      <div className="analysis-period">
        <div>
          <strong>
            {months === 1
              ? monthLabel(ctx.month)
              : `${monthLabel(data.months[0].month)} – ${monthLabel(ctx.month)}`}
          </strong>
          <p>
            {months === 1 ? "One calendar month" : `${months} calendar months`}{" "}
            ending in the selected month. The current month may be incomplete.
          </p>
          {compareYoY && data.previousYear && (
            <CoverageNote
              current={data.coverage}
              prior={data.previousYear.coverage}
            />
          )}
        </div>
        <button
          className="button subtle amount-display-switch"
          role="switch"
          aria-checked={compareYoY}
          onClick={() => setCompareYoY((value) => !value)}
        >
          <span className="amount-display-track" aria-hidden="true" />
          Compare to previous year
        </button>
      </div>
      <div className="metric-grid">
        <Metric
          label="Net spending"
          value={fmt(totals.spending)}
          caption="Booked expenses minus refunds"
          delta={
            compareYoY ? (
              <YoYDelta metric={yoy.spending} fmt={fmt} invert />
            ) : null
          }
          icon={<ArrowUpRight size={16} />}
          featured
        />
        <Metric
          label="Income"
          value={fmt(totals.income)}
          caption={`${fmt(Math.round(totals.income / months))}/mo average · excluding transfers`}
          delta={compareYoY ? <YoYDelta metric={yoy.income} fmt={fmt} /> : null}
          icon={<ArrowDownLeft size={16} />}
        />
        <Metric
          label="Monthly average"
          value={fmt(Math.round(totals.spending / months))}
          caption={
            totals.spendingRate !== null
              ? `${totals.spendingRate.toFixed(1)}% of income spent over ${months} ${months === 1 ? "month" : "months"}`
              : `Net spending divided by ${months} ${months === 1 ? "month" : "months"}`
          }
          delta={
            compareYoY ? (
              <YoYDelta metric={monthlyAverageYoY} fmt={fmt} invert />
            ) : null
          }
          icon={<CalendarDays size={16} />}
        />
        <Metric
          label="Net cash flow"
          value={fmt(totals.afterContributions)}
          caption={
            totals.savingsRate !== null
              ? `${totals.savingsRate.toFixed(1)}% saved before contributions · ${fmt(totals.contributions)} invested & pension`
              : `${fmt(totals.contributions)} net investment & pension contributions included`
          }
          delta={
            compareYoY ? <YoYDelta metric={yoy.netCashFlow} fmt={fmt} /> : null
          }
          icon={<WalletCards size={16} />}
        />
      </div>
      <section className="panel">
        <SectionTitle
          title="Spending and income"
          description="Monthly spending and income, with cumulative net cash flow after spending, refunds, and investment and pension contributions. Select a month to explore its breakdowns."
        />
        <CashFlowChart
          months={data.months}
          currency={ctx.currency}
          formatAmount={percentages ? fmt : undefined}
          selected={selectedMonth}
          onSelect={selectMonth}
        />
        <div className="analysis-note">
          Spending includes refunds. Transfers are excluded. Investment and
          pension contributions affect net cash flow, not spending.
        </div>
      </section>
      <div className="analysis-filters">
        <label>
          Breakdown period
          <select
            aria-label="Breakdown period"
            value={selectedMonth}
            onChange={(event) => {
              setSelectedMonth(event.target.value);
              setMerchant(null);
            }}
          >
            <option value="">
              {months === 1 ? "Entire month" : `All ${months} months`}
            </option>
            {data.months.map((point) => (
              <option key={point.month} value={point.month}>
                {monthLabel(point.month)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Category
          <select
            aria-label="Analysis category"
            value={category}
            onChange={(event) => {
              setCategory(event.target.value);
              setMerchant(null);
            }}
          >
            {[
              <option key="all" value="">
                All categories
              </option>,
              ...allCategories.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              )),
            ]}
          </select>
        </label>
        {(selectedMonth || category) && (
          <button
            className="button subtle"
            onClick={() => {
              setSelectedMonth("");
              setCategory("");
              setMerchant(null);
            }}
          >
            Reset filters
          </button>
        )}
        <div className="analysis-filter-actions">
          <span className="muted small" role="status">
            {periodLabel} · {categoryName}
          </span>
          <TextLink onClick={() => ctx.navigate(periodTransactionsUrl)}>
            View transactions
          </TextLink>
        </div>
      </div>
      <div className="analysis-grid">
        <section className="panel analysis-category-panel">
          <SectionTitle
            title="Where the money goes"
            description={`${periodLabel} · select a category to explore its trend and merchants.`}
          />
          {compareYoY && selectedMonth && data.previousYear && (
            <CoverageNote
              current={data.coverage.filter(
                (row) => row.month === selectedMonth,
              )}
              prior={data.previousYear.coverage.filter(
                (row) => row.month === priorSelectedMonth,
              )}
            />
          )}
          {breakdown.categories.length ? (
            <>
              <div className="donut-wrap analysis-donut">
                <svg
                  viewBox="0 0 200 200"
                  aria-label="Spending share by category"
                >
                  <circle
                    cx="100"
                    cy="100"
                    r="76"
                    fill="none"
                    stroke="#eceee9"
                    strokeWidth="20"
                  />
                  {segments.map((segment) => (
                    <g
                      key={segment.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`Filter ${segment.name}: ${fmt(segment.amount)}, ${segment.span.toFixed(1)}%`}
                      aria-pressed={category === segment.id}
                      className="analysis-mark"
                      onClick={() => selectCategory(segment.id)}
                      onKeyDown={(event) =>
                        activate(event, () => selectCategory(segment.id))
                      }
                    >
                      <title>
                        {segment.name}: {fmt(segment.amount)} (
                        {segment.span.toFixed(1)}%)
                      </title>
                      <circle
                        cx="100"
                        cy="100"
                        r="76"
                        fill="none"
                        stroke={segment.color}
                        strokeWidth={category === segment.id ? 26 : 20}
                        opacity={category && category !== segment.id ? 0.3 : 1}
                        pathLength="100"
                        strokeDasharray={`${segment.span} ${100 - segment.span}`}
                        strokeDashoffset={-segment.offset}
                        transform="rotate(-90 100 100)"
                      />
                    </g>
                  ))}
                </svg>
                <div className="donut-center">
                  <span>Net spending</span>
                  <strong>{fmt(breakdownTotal)}</strong>
                  <small>{periodLabel}</small>
                </div>
              </div>
              <div className="analysis-category-list">
                {breakdown.categories.map((row) => {
                  const catDelta = categoryYoY.get(row.id);
                  return (
                    <button
                      key={row.id}
                      className={category === row.id ? "selected" : ""}
                      aria-pressed={category === row.id}
                      onClick={() => selectCategory(row.id)}
                    >
                      <span className="analysis-category-name">
                        <i style={{ background: row.color }} />
                        {row.name}
                      </span>
                      <span>
                        <strong>{fmt(row.amount)}</strong>
                        <small>
                          {row.amount > 0
                            ? `${((row.amount / positiveTotal) * 100).toFixed(1)}%`
                            : row.amount < 0
                              ? "Net refunds"
                              : "Fully refunded"}
                          {catDelta && (
                            <CategoryYoYBadge metric={catDelta} fmt={fmt} />
                          )}
                        </small>
                      </span>
                    </button>
                  );
                })}
              </div>
              {breakdown.categories.some((row) => row.amount < 0) && (
                <div className="analysis-note">
                  The ring shows categories with positive net spending.
                  Categories with net refunds are listed separately and reduce
                  the total.
                </div>
              )}
            </>
          ) : (
            <Empty
              title="No spending in this period"
              text="Select another month or import transactions to see category shares."
            />
          )}
        </section>
        <section className="panel">
          <SectionTitle
            title="Top merchants"
            description={`${periodLabel} · ${categoryName}. Select a merchant for monthly totals.`}
            action={
              <select
                aria-label="Number of merchants"
                value={merchantLimit}
                onChange={(event) =>
                  setMerchantLimit(Number(event.target.value))
                }
              >
                <option value={10}>Top 10</option>
                <option value={20}>Top 20</option>
                <option value={0}>All</option>
              </select>
            }
          />
          {merchantRows.length ? (
            <div className="analysis-merchants">
              {merchantRows
                .slice(0, merchantLimit || undefined)
                .map((row, index) => (
                  <button
                    key={row.merchant}
                    aria-pressed={merchant === row.merchant}
                    className={`analysis-merchant ${merchant === row.merchant ? "selected" : ""}`}
                    onClick={() =>
                      setMerchant(
                        row.merchant === merchant ? null : row.merchant,
                      )
                    }
                  >
                    <span className="analysis-merchant-heading">
                      <span>
                        {index + 1}. {row.merchant || "Unknown merchant"}
                      </span>
                      <strong className={row.amount < 0 ? "negative" : ""}>
                        {fmt(row.amount)}
                      </strong>
                    </span>
                    <span className="analysis-horizontal-track">
                      <i
                        style={{
                          width: `${(Math.abs(row.amount) / merchantMax) * 100}%`,
                          background:
                            row.amount < 0
                              ? "var(--danger)"
                              : selectedCategory?.color || "var(--green)",
                        }}
                      />
                    </span>
                  </button>
                ))}
              {selectedMerchantProfile && (
                <div className="analysis-merchant-detail" role="status">
                  <div className="analysis-merchant-detail-head">
                    <div>
                      <strong>
                        {selectedMerchantProfile.merchant || "Unknown merchant"}
                      </strong>
                      <p>
                        {periodLabel} · {categoryName}
                      </p>
                    </div>
                    <TextLink
                      onClick={() =>
                        ctx.navigate(
                          transactionsDrillThroughUrl({
                            from: data.from,
                            to: data.to,
                            currency: ctx.currency,
                            selectedMonth,
                            category,
                            merchant: selectedMerchantProfile.merchant,
                          }),
                        )
                      }
                    >
                      View transactions
                    </TextLink>
                  </div>
                  <div className="analysis-merchant-stats">
                    <div>
                      <span>Net spending</span>
                      <strong>{fmt(selectedMerchantProfile.totalSpend)}</strong>
                    </div>
                    <div>
                      <span>Transactions</span>
                      <strong>
                        {selectedMerchantProfile.transactionCount}
                      </strong>
                    </div>
                    <div>
                      <span>Avg net spend / transaction</span>
                      <strong>
                        {selectedMerchantProfile.averagePurchase !== null
                          ? fmt(selectedMerchantProfile.averagePurchase)
                          : "—"}
                      </strong>
                    </div>
                    <div>
                      <span>Active months</span>
                      <strong>
                        {selectedMerchantProfile.activeMonths}/
                        {selectedMerchantProfile.totalMonths}
                      </strong>
                    </div>
                  </div>
                  <div className="analysis-merchant-months">
                    {selectedMerchantProfile.monthly.map((entry) => (
                      <button
                        key={entry.month}
                        onClick={() => selectMonth(entry.month)}
                        aria-pressed={selectedMonth === entry.month}
                      >
                        <small>{monthLabel(entry.month, true)}</small>
                        <strong>{fmt(entry.amount)}</strong>
                        {entry.count > 0 && (
                          <span className="analysis-merchant-month-count">
                            {entry.count} tx
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <Empty
              title="No merchants in this selection"
              text="Try another month or category."
            />
          )}
        </section>
      </div>
      <section className="panel">
        <SectionTitle
          title="Category spending over time"
          description={`${categoryName} · net spending each month with period average and median baselines. Select a category above to follow its trend.`}
        />
        <CategoryTrend
          points={breakdown.categoryTrend}
          currency={ctx.currency}
          formatAmount={percentages ? fmt : undefined}
          color={selectedCategory?.color || "var(--green)"}
          selected={selectedMonth}
          onSelect={selectMonth}
        />
      </section>
      <section className="panel analysis-budget-panel">
        <SectionTitle
          title="Budget vs. actual history"
          description="Saved monthly category budgets compared against actual booked spending across the selected period."
          action={
            <TextLink onClick={() => ctx.navigate("/goals")}>
              Manage budgets
            </TextLink>
          }
        />
        {budgetHistory.hasBudgets ? (
          <div className="analysis-budget-body">
            <div className="analysis-budget-summary">
              <div>
                <span>Budgeted</span>
                <strong>{fmt(budgetHistory.totals.totalBudget)}</strong>
              </div>
              <div>
                <span>Actual</span>
                <strong>{fmt(budgetHistory.totals.totalActual)}</strong>
              </div>
              <div>
                <span>Variance</span>
                <strong
                  className={
                    budgetHistory.totals.totalVariance < 0
                      ? "negative"
                      : "positive"
                  }
                >
                  {formatSignedAmount(budgetHistory.totals.totalVariance, fmt)}
                </strong>
              </div>
              <div>
                <span>Adherence</span>
                <strong>
                  {budgetHistory.totals.withinBudgetCells}/
                  {budgetHistory.totals.budgetedCells} on track
                </strong>
                <small>
                  {budgetHistory.totals.monthsWithinBudget}/
                  {budgetHistory.totals.budgetedMonths} months within total
                  budget
                </small>
              </div>
            </div>
            <div className="table-scroll">
              <table className="analysis-budget-table">
                <thead>
                  <tr>
                    <th>Category</th>
                    {data.months.map((point) => (
                      <th key={point.month}>{monthLabel(point.month, true)}</th>
                    ))}
                    <th>On track</th>
                    <th>Variance</th>
                  </tr>
                </thead>
                <tbody>
                  {budgetHistory.categories.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <button
                          className="analysis-budget-category"
                          onClick={() => selectCategory(row.id)}
                          aria-pressed={category === row.id}
                        >
                          <i style={{ background: row.color }} />
                          <span>{row.name}</span>
                        </button>
                      </td>
                      {row.months.map((cell) => (
                        <td
                          key={cell.month}
                          className={`analysis-budget-cell ${cell.status}`}
                        >
                          {cell.budget !== null ? (
                            <>
                              <strong>{fmt(cell.actual)}</strong>
                              <small>/ {fmt(cell.budget)}</small>
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      ))}
                      <td className="analysis-budget-adherence">
                        {row.withinBudgetMonths}/{row.budgetedMonths}
                      </td>
                      <td
                        className={`analysis-budget-variance ${row.totalVariance < 0 ? "negative" : "positive"}`}
                      >
                        {formatSignedAmount(row.totalVariance, fmt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <Empty
            title="No saved category budgets in this period"
            text="Set monthly category limits in Goals to track budget adherence over time."
          >
            <TextLink onClick={() => ctx.navigate("/goals")}>
              Set category limits in Goals
            </TextLink>
          </Empty>
        )}
      </section>
    </div>
  );
}

export function ContributionHistory({
  context: ctx,
  months,
}: {
  context: AppContext;
  months: number;
}) {
  const { data, error, loading } = useData<SpendingAnalysis>(
    `spending-analysis?month=${ctx.month}&currency=${ctx.currency}&months=${months}`,
    ctx.revision,
    30000,
  );
  if (!data)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  const fmt = (value: number) => formatMoney(value, ctx.currency);
  const periodEnd = new Date(
    new Date(`${data.to}T12:00:00Z`).getTime() - 86400000,
  )
    .toISOString()
    .slice(0, 10);
  const contributionKinds = [
    {
      kind: "investment",
      label: "Investment transfers",
      totals: data.investment,
    },
    { kind: "pension", label: "Pension contributions", totals: data.pension },
  ].filter(
    ({ totals }) => totals.history_contributed || totals.history_withdrawn,
  );
  return (
    <>
      <ErrorMessage message={error} />{" "}
      {contributionKinds.length > 0 && (
        <section className="panel contributions-panel">
          <SectionTitle title="Contribution history" />
          <div className="metric-grid contribution-grid">
            {contributionKinds.map(({ kind, label, totals }) => (
              <div className="metric" key={kind}>
                <div className="metric-label">
                  {label}
                  <span>
                    <Landmark size={16} />
                  </span>
                </div>
                <div className="metric-value">{fmt(totals.contributed)}</div>
                <div className="metric-caption">Contributed in this period</div>
                {totals.withdrawn !== 0 && (
                  <p className="form-help">
                    {fmt(totals.withdrawn)} returned · {fmt(totals.net)} net
                  </p>
                )}
                <p className="form-help">
                  {fmt(totals.history_contributed)} contributed in imported
                  history through this month
                  {totals.history_withdrawn !== 0
                    ? ` · ${fmt(totals.history_withdrawn)} returned · ${fmt(totals.history_net)} net`
                    : ""}
                </p>
                <TextLink
                  onClick={() =>
                    ctx.navigate(
                      `/transactions?kind=${kind}&from=${data.from}&to=${periodEnd}&currency=${ctx.currency}`,
                    )
                  }
                >
                  View transfers
                </TextLink>
              </div>
            ))}
          </div>
          {data.months.length > 0 && (
            <div className="table-scroll">
              <table className="contribution-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>Investments, net</th>
                    <th>Pension, net</th>
                  </tr>
                </thead>
                <tbody>
                  {data.months.map((point) => (
                    <tr key={point.month}>
                      <td>
                        <button
                          className="text-link"
                          onClick={() =>
                            ctx.navigate(
                              `/?month=${point.month}&currency=${ctx.currency}`,
                            )
                          }
                        >
                          {monthLabel(point.month)}
                        </button>
                      </td>
                      <td>{fmt(point.investment)}</td>
                      <td>{fmt(point.pension)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {!contributionKinds.length && (
        <section className="panel">
          <SectionTitle title="Contribution history" />
          <Empty
            title="No contributions recorded"
            text="Investment and pension transfers will appear here when imported or entered."
          />
        </section>
      )}
    </>
  );
}

function formatSignedAmount(value: number, fmt: (amount: number) => string) {
  return value > 0 ? `+${fmt(value)}` : fmt(value);
}

function CoverageNote({
  current,
  prior,
}: {
  current: MonthCoverage[];
  prior: MonthCoverage[];
}) {
  const describe = (period: MonthCoverage[]) => {
    const covered = period.reduce((sum, month) => sum + month.coveredDays, 0);
    const days = period.reduce((sum, month) => sum + month.totalDays, 0);
    return `${period[0].from} – ${period[period.length - 1].to} (${covered}/${days} days covered)`;
  };
  if (!current.length || !prior.length) return null;
  const complete = completeCoverage(current) && completeCoverage(prior);
  return (
    <p className="analysis-yoy-empty" role="status">
      {describe(current)} vs {describe(prior)}.
      {!complete &&
        " Incomplete history or period still in progress. Changes are shown only for fully covered periods."}
    </p>
  );
}

function YoYDelta({
  metric,
  fmt,
  invert = false,
}: {
  metric: DeltaMetric | null;
  fmt: (amount: number) => string;
  invert?: boolean;
}) {
  if (!metric) return null;
  const tone =
    metric.delta === 0
      ? "neutral"
      : (invert ? metric.delta < 0 : metric.delta > 0)
        ? "positive"
        : "negative";
  const pct =
    metric.percent !== null
      ? ` (${metric.percent > 0 ? "+" : ""}${metric.percent.toFixed(1)}%)`
      : "";
  return (
    <div className={`analysis-yoy-delta ${tone}`}>
      {formatSignedAmount(metric.delta, fmt)}
      {pct} vs prior year
    </div>
  );
}

function CategoryYoYBadge({
  metric,
  fmt,
}: {
  metric: DeltaMetric;
  fmt: (amount: number) => string;
}) {
  const tone =
    metric.delta === 0 ? "neutral" : metric.delta < 0 ? "positive" : "negative";
  const text =
    metric.percent !== null
      ? `${metric.percent > 0 ? "+" : ""}${metric.percent.toFixed(1)}% YoY`
      : metric.prior === 0 && metric.current > 0
        ? "New YoY"
        : `${formatSignedAmount(metric.delta, fmt)} YoY`;
  return <span className={`analysis-yoy-pill ${tone}`}>{text}</span>;
}

function Metric({
  label,
  value,
  caption,
  delta,
  icon,
  featured = false,
}: {
  label: string;
  value: string;
  caption: string;
  delta?: React.ReactNode;
  icon: React.ReactNode;
  featured?: boolean;
}) {
  return (
    <div className={`metric ${featured ? "featured" : ""}`}>
      <div className="metric-label">
        {label}
        <span>{icon}</span>
      </div>
      <div className="metric-value">{value}</div>
      {delta}
      <div className="metric-caption">{caption}</div>
    </div>
  );
}

function chartScale(values: number[]) {
  const min = Math.min(0, ...values),
    max = Math.max(0, ...values);
  const low = min < 0 ? min * 1.15 : 0;
  const high = max > 0 ? max * 1.15 : min < 0 ? 0 : 100;
  const y = (value: number) => 205 - ((value - low) / (high - low)) * 180;
  return {
    y,
    ticks: Array.from(
      { length: 5 },
      (_, index) => low + ((high - low) * index) / 4,
    ),
  };
}

function ChartAxes({
  scale,
  currency,
  formatAmount,
  width,
}: {
  scale: ReturnType<typeof chartScale>;
  currency: string;
  formatAmount?: (value: number) => string;
  width: number;
}) {
  return (
    <g aria-hidden="true">
      {scale.ticks.map((tick, index) => (
        <g key={index}>
          <line
            x1="100"
            x2={width - 20}
            y1={scale.y(tick)}
            y2={scale.y(tick)}
            stroke="var(--line)"
          />
          <text
            x="90"
            y={scale.y(tick) + 4}
            textAnchor="end"
            className="analysis-axis"
          >
            {formatAmount
              ? formatAmount(tick)
              : new Intl.NumberFormat("en-IE", {
                  style: "currency",
                  currency,
                  notation: "compact",
                  maximumFractionDigits: 1,
                }).format(tick / 10 ** currencyScale(currency))}
          </text>
        </g>
      ))}
      <line
        x1="100"
        x2={width - 20}
        y1={scale.y(0)}
        y2={scale.y(0)}
        stroke="var(--muted)"
        strokeOpacity="0.75"
        strokeDasharray="5 4"
        vectorEffect="non-scaling-stroke"
      />
    </g>
  );
}

function chartWidth(count: number) {
  return Math.max(650, 116 + count * 89);
}
function chartX(index: number, count: number) {
  return count === 1
    ? 365
    : 142 + index * ((chartWidth(count) - 205) / (count - 1));
}

function CashFlowChart({
  months,
  currency,
  formatAmount,
  selected,
  onSelect,
}: {
  months: MonthlyTotals[];
  currency: string;
  formatAmount?: (value: number) => string;
  selected: string;
  onSelect: (month: string) => void;
}) {
  const [series, setSeries] = useState({
    spending: true,
    income: true,
    cumulativeNetCashFlow: true,
  });
  const clipId = useId();
  const points = cumulativeCashFlow(months);
  const width = chartWidth(points.length);
  const fmt = formatAmount ?? ((value: number) => formatMoney(value, currency));
  const [hover, setHover] = useState("");
  const scale = chartScale(
    points.flatMap((point) => [
      series.spending ? point.spending : 0,
      series.income ? point.income : 0,
      series.cumulativeNetCashFlow ? point.cumulativeNetCashFlow : 0,
    ]),
  );
  const detail = points.find((point) => point.month === (hover || selected));
  const zeroY = scale.y(0);
  const cashLine = points
    .map(
      (point, index) =>
        `${chartX(index, points.length)},${scale.y(point.cumulativeNetCashFlow)}`,
    )
    .join(" ");
  const cashArea = points.length
    ? `${chartX(0, points.length)},${zeroY} ${cashLine} ${chartX(points.length - 1, points.length)},${zeroY}`
    : "";
  const toggle = (key: keyof typeof series) =>
    setSeries((value) =>
      value[key] &&
      !Object.entries(value).some(
        ([other, visible]) => other !== key && visible,
      )
        ? value
        : { ...value, [key]: !value[key] },
    );
  return (
    <div className="analysis-chart-body">
      <div className="analysis-series" aria-label="Visible chart series">
        {(["spending", "income", "cumulativeNetCashFlow"] as const).map(
          (key) => (
            <button
              key={key}
              aria-pressed={series[key]}
              onClick={() => toggle(key)}
            >
              <i
                style={{
                  background:
                    key === "spending"
                      ? "var(--green)"
                      : key === "income"
                        ? "#9ab4a6"
                        : "linear-gradient(90deg, var(--green) 50%, var(--danger) 50%)",
                  ...(key === "cumulativeNetCashFlow"
                    ? { width: 16, height: 3, borderRadius: 2 }
                    : {}),
                }}
              />
              {key === "spending"
                ? "Spending"
                : key === "income"
                  ? "Income"
                  : "Cumulative net cash flow"}
            </button>
          ),
        )}
      </div>
      <svg
        className="analysis-chart"
        viewBox={`0 0 ${width} 250`}
        style={{
          minWidth: points.length > 6 ? chartWidth(points.length) : undefined,
        }}
        aria-label="Period spending, income and cumulative net cash flow chart"
      >
        <defs>
          <clipPath id={`${clipId}-positive`} clipPathUnits="userSpaceOnUse">
            <rect x="100" y="0" width={width - 120} height={zeroY} />
          </clipPath>
          <clipPath id={`${clipId}-negative`} clipPathUnits="userSpaceOnUse">
            <rect x="100" y={zeroY} width={width - 120} height={250 - zeroY} />
          </clipPath>
        </defs>
        {series.cumulativeNetCashFlow && (
          <g pointerEvents="none" aria-hidden="true">
            <polygon
              points={cashArea}
              fill="var(--green)"
              fillOpacity="0.08"
              clipPath={`url(#${clipId}-positive)`}
            />
            <polygon
              points={cashArea}
              fill="var(--danger)"
              fillOpacity="0.08"
              clipPath={`url(#${clipId}-negative)`}
            />
          </g>
        )}
        <ChartAxes
          scale={scale}
          currency={currency}
          formatAmount={formatAmount}
          width={width}
        />
        {points.map((point, index) => {
          const x = chartX(index, points.length);
          const action = () => onSelect(point.month);
          return (
            <g
              key={point.month}
              role="button"
              tabIndex={0}
              className="analysis-mark"
              aria-label={`Explore ${monthLabel(point.month)}: spending ${fmt(point.spending)}, income ${fmt(point.income)}, cumulative net cash flow ${fmt(point.cumulativeNetCashFlow)}`}
              aria-pressed={selected === point.month}
              onClick={action}
              onKeyDown={(event) => activate(event, action)}
              onMouseEnter={() => setHover(point.month)}
              onMouseLeave={() => setHover("")}
              onFocus={() => setHover(point.month)}
              onBlur={() => setHover("")}
            >
              <rect
                x={x - 40}
                y="18"
                width="80"
                height="220"
                rx="6"
                fill={
                  selected === point.month || hover === point.month
                    ? "var(--surface-hover)"
                    : "transparent"
                }
              />
              {(["spending", "income"] as const)
                .filter((key) => series[key])
                .map((key, bar) => (
                  <rect
                    key={key}
                    x={
                      x +
                      (series.income && series.spending ? bar * 25 - 24 : -11)
                    }
                    y={Math.min(scale.y(point[key]), scale.y(0))}
                    width="22"
                    height={Math.abs(scale.y(point[key]) - scale.y(0))}
                    rx="3"
                    fill={key === "spending" ? "var(--green)" : "#9ab4a6"}
                  />
                ))}
              <text x={x} y="232" textAnchor="middle" className="analysis-axis">
                {monthLabel(point.month, true)}
              </text>
            </g>
          );
        })}
        {series.cumulativeNetCashFlow && (
          <g pointerEvents="none">
            <g aria-label="Cumulative net cash flow line">
              {(["positive", "negative"] as const).map((sign) => (
                <polyline
                  key={sign}
                  fill="none"
                  stroke={
                    sign === "positive" ? "var(--green)" : "var(--danger)"
                  }
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                  clipPath={`url(#${clipId}-${sign})`}
                  points={cashLine}
                />
              ))}
            </g>
            {points.map((point, index) => (
              <circle
                key={point.month}
                cx={chartX(index, points.length)}
                cy={scale.y(point.cumulativeNetCashFlow)}
                r={
                  selected === point.month || hover === point.month ? 5.5 : 3.5
                }
                fill="var(--surface)"
                stroke={
                  point.cumulativeNetCashFlow < 0
                    ? "var(--danger)"
                    : point.cumulativeNetCashFlow > 0
                      ? "var(--green)"
                      : "var(--muted)"
                }
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </g>
        )}
      </svg>
      <div className="analysis-chart-detail" role="status">
        {detail ? (
          <>
            <strong>{monthLabel(detail.month)}</strong>
            <span>Spending {fmt(detail.spending)}</span>
            <span>Income {fmt(detail.income)}</span>
            <span
              style={{
                color:
                  detail.cumulativeNetCashFlow < 0
                    ? "var(--danger)"
                    : detail.cumulativeNetCashFlow > 0
                      ? "var(--green)"
                      : "var(--muted)",
                fontWeight: 600,
              }}
            >
              Cumulative net cash flow {fmt(detail.cumulativeNetCashFlow)}
            </span>
            <span>
              Net cash flow{" "}
              {fmt(
                detail.income -
                  detail.spending -
                  detail.investment -
                  detail.pension,
              )}
            </span>
          </>
        ) : (
          <span>
            Hover or focus a month for exact totals. Select it to filter the
            breakdowns.
          </span>
        )}
      </div>
    </div>
  );
}

function CategoryTrend({
  points,
  currency,
  formatAmount,
  color,
  selected,
  onSelect,
}: {
  points: { month: string; amount: number }[];
  currency: string;
  formatAmount?: (value: number) => string;
  color: string;
  selected: string;
  onSelect: (month: string) => void;
}) {
  const fmt = formatAmount ?? ((value: number) => formatMoney(value, currency));
  const [hover, setHover] = useState("");
  const baseline = trendBaseline(points);
  const width = chartWidth(points.length);
  const scale = chartScale([
    ...points.map((point) => point.amount),
    baseline.average,
    baseline.median,
  ]);
  const detail = points.find((point) => point.month === (hover || selected));
  const showBaselines =
    points.length > 1 && (baseline.average !== 0 || baseline.median !== 0);
  const avgY = scale.y(baseline.average);
  const medY = scale.y(baseline.median);
  const linesClose = Math.abs(avgY - medY) < 14;
  const avgLabelY = linesClose
    ? avgY <= medY
      ? avgY - 4
      : avgY + 11
    : avgY - 4;
  const medLabelY = linesClose
    ? medY < avgY
      ? medY - 4
      : medY + 11
    : medY - 4;
  return (
    <div className="analysis-chart-body">
      {points.length > 0 && (
        <div
          className="analysis-baseline-legend"
          aria-label="Trend baseline statistics"
        >
          <span>
            <i className="analysis-baseline-swatch average" />
            Average <strong>{fmt(baseline.average)}</strong>/mo
          </span>
          <span>
            <i className="analysis-baseline-swatch median" />
            Median <strong>{fmt(baseline.median)}</strong>/mo
          </span>
          {baseline.activeMonths > 0 &&
            baseline.activeMonths < baseline.totalMonths && (
              <span className="muted">
                Active months ({baseline.activeMonths}/{baseline.totalMonths}):
                avg {fmt(baseline.activeAverage)} · median{" "}
                {fmt(baseline.activeMedian)}
              </span>
            )}
        </div>
      )}
      <svg
        className="analysis-chart"
        viewBox={`0 0 ${width} 250`}
        style={{
          minWidth: points.length > 6 ? width : undefined,
        }}
        aria-label="Monthly category spending trend"
      >
        <ChartAxes
          scale={scale}
          currency={currency}
          formatAmount={formatAmount}
          width={width}
        />
        {showBaselines && (
          <g pointerEvents="none" aria-hidden="true">
            <line
              x1="100"
              x2={width - 20}
              y1={avgY}
              y2={avgY}
              stroke="var(--ink-secondary)"
              strokeOpacity="0.6"
              strokeWidth="1.5"
              strokeDasharray="6 4"
              vectorEffect="non-scaling-stroke"
            />
            <text
              x={width - 24}
              y={avgLabelY}
              textAnchor="end"
              className="analysis-baseline-label average"
            >
              Avg {fmt(baseline.average)}
            </text>
            <line
              x1="100"
              x2={width - 20}
              y1={medY}
              y2={medY}
              stroke="var(--amber)"
              strokeOpacity="0.85"
              strokeWidth="1.75"
              strokeDasharray="2 4"
              vectorEffect="non-scaling-stroke"
            />
            <text
              x={width - 24}
              y={medLabelY}
              textAnchor="end"
              className="analysis-baseline-label median"
            >
              Median {fmt(baseline.median)}
            </text>
          </g>
        )}
        <polyline
          fill="none"
          stroke={color}
          strokeWidth="3"
          strokeLinejoin="round"
          points={points
            .map(
              (point, index) =>
                `${chartX(index, points.length)},${scale.y(point.amount)}`,
            )
            .join(" ")}
        />
        {points.map((point, index) => {
          const x = chartX(index, points.length),
            action = () => onSelect(point.month);
          return (
            <g
              key={point.month}
              className="analysis-mark"
              role="button"
              tabIndex={0}
              aria-label={`Explore ${monthLabel(point.month)}: ${fmt(point.amount)} net spending`}
              aria-pressed={selected === point.month}
              onClick={action}
              onKeyDown={(event) => activate(event, action)}
              onMouseEnter={() => setHover(point.month)}
              onMouseLeave={() => setHover("")}
              onFocus={() => setHover(point.month)}
              onBlur={() => setHover("")}
            >
              <rect
                x={x - 35}
                y="15"
                width="70"
                height="225"
                fill="transparent"
              />
              <circle
                cx={x}
                cy={scale.y(point.amount)}
                r={selected === point.month || hover === point.month ? 8 : 5}
                fill={color}
                stroke="var(--surface)"
                strokeWidth="2"
              />
              <text x={x} y="232" textAnchor="middle" className="analysis-axis">
                {monthLabel(point.month, true)}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="analysis-chart-detail" role="status">
        {detail ? (
          <>
            <strong>{monthLabel(detail.month)}</strong>
            <span>Net spending {fmt(detail.amount)}</span>
            {showBaselines && (
              <span>
                vs avg{" "}
                {formatSignedAmount(detail.amount - baseline.average, fmt)}
              </span>
            )}
          </>
        ) : (
          <span>
            Hover or focus a point for exact spending. Select a point to explore
            that month.
          </span>
        )}
      </div>
    </div>
  );
}
