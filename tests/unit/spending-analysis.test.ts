import { expect, it } from "vitest";
import {
  analysisBreakdown,
  monthlyCoverage,
  completeCoverage,
  budgetHistorySummary,
  cumulativeCashFlow,
  earnSpendSummary,
  inclusiveEndDate,
  merchantProfile,
  monthInclusiveRange,
  transactionsDrillThroughUrl,
  trendBaseline,
  yoyComparison,
  type SpendingAnalysis,
} from "../../src/lib/spending-analysis";
import { periodWindow } from "../../src/server/reporting";

function makeAnalysis(
  overrides: Partial<SpendingAnalysis> = {},
): SpendingAnalysis {
  return {
    month: "2026-10",
    currency: "EUR",
    from: "2026-05-01",
    to: "2026-11-01",
    investment: {
      contributed: 0,
      withdrawn: 0,
      net: 0,
      history_contributed: 0,
      history_withdrawn: 0,
      history_net: 0,
    },
    pension: {
      contributed: 0,
      withdrawn: 0,
      net: 0,
      history_contributed: 0,
      history_withdrawn: 0,
      history_net: 0,
    },
    months: [
      "2026-05",
      "2026-06",
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
    ].map((month) => ({
      month,
      spending: 0,
      income: 0,
      investment: 0,
      pension: 0,
    })),
    categories: [],
    merchants: [],
    merchantTotals: [],
    coverage: [],
    ...overrides,
  };
}

it("accumulates net cash flow including refunds, contributions and withdrawals and resets for each period", () => {
  const months = [
    {
      month: "2026-01",
      income: 10000,
      spending: 15000,
      investment: 2000,
      pension: 500,
    },
    {
      month: "2026-02",
      income: 10000,
      spending: -1000,
      investment: -2000,
      pension: 500,
    },
    { month: "2026-03", income: 0, spending: 0, investment: 0, pension: 0 },
  ];
  expect(
    cumulativeCashFlow(months).map((point) => point.cumulativeNetCashFlow),
  ).toEqual([-7500, 5000, 5000]);
  expect(
    cumulativeCashFlow(months.slice(1)).map(
      (point) => point.cumulativeNetCashFlow,
    ),
  ).toEqual([12500, 12500]);
  const summary = earnSpendSummary(months);
  expect(summary).toMatchObject({
    months: 3,
    activeMonths: 2,
    income: 20000,
    spending: 14000,
    contributions: 1000,
    surplus: 6000,
    afterContributions: 5000,
    spendingRate: 70,
    savingsRate: 30,
  });
  expect(
    earnSpendSummary([
      {
        month: "2026-01",
        income: 0,
        spending: 5000,
        investment: 0,
        pension: 0,
      },
    ]),
  ).toMatchObject({
    surplus: -5000,
    spendingRate: null,
    savingsRate: null,
  });
});

it("keeps split purchases and refunds in the correct month, category and merchant", () => {
  const data = makeAnalysis({
    categories: [
      {
        month: "2026-05",
        id: "groceries",
        name: "Groceries",
        color: "green",
        amount: 600,
      },
      {
        month: "2026-05",
        id: "gifts",
        name: "Gifts",
        color: "blue",
        amount: 400,
      },
      {
        month: "2026-06",
        id: "groceries",
        name: "Groceries",
        color: "green",
        amount: -200,
      },
      {
        month: "2026-10",
        id: "gifts",
        name: "Gifts",
        color: "blue",
        amount: -900,
      },
    ],
    merchantTotals: [
      { month: "2026-05", merchant: "Market", amount: 1000, count: 2 },
      { month: "2026-06", merchant: "Market", amount: -200, count: 1 },
      { month: "2026-10", merchant: "Shop", amount: -900, count: 1 },
    ],
    merchants: [
      {
        month: "2026-05",
        category_id: "groceries",
        merchant: "Market",
        amount: 600,
        count: 2,
      },
      {
        month: "2026-05",
        category_id: "gifts",
        merchant: "Market",
        amount: 400,
        count: 1,
      },
      {
        month: "2026-06",
        category_id: "groceries",
        merchant: "Market",
        amount: -200,
        count: 1,
      },
      {
        month: "2026-10",
        category_id: "gifts",
        merchant: "Shop",
        amount: -900,
        count: 1,
      },
    ],
  });
  const all = analysisBreakdown(data);
  expect(all.categories.map((row) => [row.id, row.amount])).toEqual([
    ["groceries", 400],
    ["gifts", -500],
  ]);
  expect(all.merchants).toEqual([
    { merchant: "Market", amount: 800, count: 3 },
    { merchant: "Shop", amount: -900, count: 1 },
  ]);
  const filtered = analysisBreakdown(data, "2026-05", "groceries");
  expect(filtered.categories.reduce((sum, row) => sum + row.amount, 0)).toBe(
    1000,
  );
  expect(filtered.merchants).toEqual([
    { merchant: "Market", amount: 600, count: 2 },
  ]);
  expect(filtered.categoryTrend.map((row) => row.amount)).toEqual([
    600, -200, 0, 0, 0, 0,
  ]);
  expect(analysisBreakdown(data, "2026-07").merchants).toEqual([]);
});

it("computes average and median trend baselines for all months and active months", () => {
  expect(trendBaseline([])).toEqual({
    totalMonths: 0,
    activeMonths: 0,
    average: 0,
    median: 0,
    activeAverage: 0,
    activeMedian: 0,
  });

  // Odd count with an outlier and two zero months
  const points = [
    { month: "2026-01", amount: 0 },
    { month: "2026-02", amount: 10000 },
    { month: "2026-03", amount: 12000 },
    { month: "2026-04", amount: 50000 },
    { month: "2026-05", amount: 0 },
  ];
  expect(trendBaseline(points)).toEqual({
    totalMonths: 5,
    activeMonths: 3,
    average: 14400,
    median: 10000,
    activeAverage: 24000,
    activeMedian: 12000,
  });

  // Even count rounds median to nearest integer minor unit
  expect(
    trendBaseline([
      { month: "2026-01", amount: 100 },
      { month: "2026-02", amount: 101 },
      { month: "2026-03", amount: 300 },
      { month: "2026-04", amount: 400 },
    ]),
  ).toEqual({
    totalMonths: 4,
    activeMonths: 4,
    average: 225,
    median: 201,
    activeAverage: 225,
    activeMedian: 201,
  });
});

it("computes YoY comparisons safely with missing or zero prior-year data", () => {
  expect(
    yoyComparison(
      { spending: 50000, income: 80000, netCashFlow: 30000 },
      undefined,
    ),
  ).toEqual({
    hasPriorData: false,
    spending: null,
    income: null,
    netCashFlow: null,
    categories: new Map(),
  });

  expect(
    yoyComparison(
      { spending: 50000, income: 80000, netCashFlow: 30000 },
      {
        spending: 0,
        income: 0,
        netCashFlow: 0,
        activeMonths: 0,
        categories: [],
      },
    ).hasPriorData,
  ).toBe(false);

  const result = yoyComparison(
    {
      spending: 60000,
      income: 100000,
      netCashFlow: 25000,
      categories: [
        { id: "groceries", amount: 24000 },
        { id: "travel", amount: 15000 },
      ],
    },
    {
      spending: 50000,
      income: 80000,
      netCashFlow: -10000,
      activeMonths: 6,
      categories: [
        { id: "groceries", amount: 20000 },
        { id: "dining", amount: 8000 },
      ],
    },
  );
  expect(result.hasPriorData).toBe(true);
  expect(result.spending).toEqual({
    current: 60000,
    prior: 50000,
    delta: 10000,
    percent: 20,
  });
  expect(result.income).toEqual({
    current: 100000,
    prior: 80000,
    delta: 20000,
    percent: 25,
  });
  // Negative prior netCashFlow must yield null percentage (no misleading sign flip)
  expect(result.netCashFlow).toEqual({
    current: 25000,
    prior: -10000,
    delta: 35000,
    percent: null,
  });
  expect(result.categories.get("groceries")).toEqual({
    current: 24000,
    prior: 20000,
    delta: 4000,
    percent: 20,
  });
  // New category with 0 prior spend yields null percentage
  expect(result.categories.get("travel")).toEqual({
    current: 15000,
    prior: 0,
    delta: 15000,
    percent: null,
  });
  // Category present only in prior year shows -100%
  expect(result.categories.get("dining")).toEqual({
    current: 0,
    prior: 8000,
    delta: -8000,
    percent: -100,
  });
});

it("summarizes monthly budget vs actual adherence and variance", () => {
  const months = ["2026-01", "2026-02", "2026-03"];
  const empty = budgetHistorySummary(months, [], []);
  expect(empty.hasBudgets).toBe(false);
  expect(empty.categories).toEqual([]);

  const summary = budgetHistorySummary(
    months,
    [
      {
        month: "2026-01",
        id: "groceries",
        name: "Groceries",
        color: "#1b5e43",
        amount: 28000,
      },
      {
        month: "2026-02",
        id: "groceries",
        name: "Groceries",
        color: "#1b5e43",
        amount: 35000,
      },
      {
        month: "2026-03",
        id: "groceries",
        name: "Groceries",
        color: "#1b5e43",
        amount: 25000,
      },
      {
        month: "2026-01",
        id: "dining",
        name: "Dining",
        color: "#965d14",
        amount: 12000,
      },
    ],
    [
      { month: "2026-01", category_id: "groceries", budget: 30000 },
      { month: "2026-02", category_id: "groceries", budget: 30000 },
      { month: "2026-01", category_id: "dining", budget: 10000 },
      { month: "2026-02", category_id: "travel", budget: 15000 },
    ],
    [{ id: "travel", name: "Travel", color: "#2b6cb0" }],
  );

  expect(summary.hasBudgets).toBe(true);
  expect(summary.categories.map((row) => row.id)).toEqual([
    "groceries",
    "travel",
    "dining",
  ]);
  const groceries = summary.categories[0];
  expect(groceries).toMatchObject({
    budgetedMonths: 2,
    withinBudgetMonths: 1,
    overBudgetMonths: 1,
    totalBudget: 60000,
    totalActual: 63000,
    totalVariance: -3000,
  });
  expect(groceries.months[2]).toEqual({
    month: "2026-03",
    budget: null,
    actual: 25000,
    variance: null,
    status: "unbudgeted",
  });
  // Budgeted category with zero actual spend resolves name from catalog
  const travel = summary.categories[1];
  expect(travel).toMatchObject({
    name: "Travel",
    withinBudgetMonths: 1,
    overBudgetMonths: 0,
    totalBudget: 15000,
    totalActual: 0,
    totalVariance: 15000,
  });
  expect(summary.totals).toEqual({
    totalBudget: 85000,
    totalActual: 75000,
    totalVariance: 10000,
    budgetedMonths: 2,
    monthsWithinBudget: 2,
    overBudgetMonths: 0,
    budgetedCells: 4,
    withinBudgetCells: 2,
    overBudgetCells: 2,
  });
});

it("computes merchant profile with transaction counts, average purchase, and monthly history", () => {
  const data = makeAnalysis({
    months: ["2026-05", "2026-06", "2026-07"].map((month) => ({
      month,
      spending: 0,
      income: 0,
      investment: 0,
      pension: 0,
    })),
    merchantTotals: [
      { month: "2026-05", merchant: "Corner Store", amount: 6000, count: 3 },
      { month: "2026-07", merchant: "Corner Store", amount: 3000, count: 2 },
    ],
    merchants: [
      {
        month: "2026-05",
        category_id: "groceries",
        merchant: "Corner Store",
        amount: 4500,
        count: 3,
      },
      {
        month: "2026-05",
        category_id: "household",
        merchant: "Corner Store",
        amount: 1500,
        count: 1,
      },
      {
        month: "2026-07",
        category_id: "groceries",
        merchant: "Corner Store",
        amount: 3000,
        count: 2,
      },
    ],
  });

  expect(merchantProfile(data, "Corner Store")).toEqual({
    merchant: "Corner Store",
    totalSpend: 9000,
    transactionCount: 5,
    averagePurchase: 1800,
    activeMonths: 2,
    totalMonths: 3,
    monthly: [
      { month: "2026-05", amount: 6000, count: 3 },
      { month: "2026-06", amount: 0, count: 0 },
      { month: "2026-07", amount: 3000, count: 2 },
    ],
  });

  expect(
    merchantProfile(data, "Corner Store", "2026-05", "groceries"),
  ).toMatchObject({
    totalSpend: 4500,
    transactionCount: 3,
    averagePurchase: 1500,
    activeMonths: 2,
  });

  expect(merchantProfile(data, "Corner Store", "2026-06")).toMatchObject({
    totalSpend: 0,
    transactionCount: 0,
    averagePurchase: null,
  });
});

it("builds reconciling transaction drill-through URLs and supports 1-24 month period windows", () => {
  expect(inclusiveEndDate("2026-11-01")).toBe("2026-10-31");
  expect(monthInclusiveRange("2024-02")).toEqual({
    from: "2024-02-01",
    to: "2024-02-29",
  });
  expect(monthInclusiveRange("2026-02")).toEqual({
    from: "2026-02-01",
    to: "2026-02-28",
  });

  expect(
    transactionsDrillThroughUrl({
      from: "2026-05-01",
      to: "2026-11-01",
      currency: "EUR",
      category: "groceries",
    }),
  ).toBe(
    "/transactions?from=2026-05-01&to=2026-10-31&currency=EUR&status=BOOK&kind=spending&category=groceries",
  );

  expect(
    transactionsDrillThroughUrl({
      from: "2026-05-01",
      to: "2026-11-01",
      currency: "EUR",
      selectedMonth: "2026-06",
      category: "groceries",
      merchant: "Corner Store",
    }),
  ).toBe(
    "/transactions?from=2026-06-01&to=2026-06-30&currency=EUR&status=BOOK&kind=spending&category=groceries&merchantGroup=Corner+Store",
  );

  expect(periodWindow("2026-06", 18)).toEqual({
    from: "2025-01-01",
    to: "2026-07-01",
  });
  expect(periodWindow("2026-06", 24)).toEqual({
    from: "2024-07-01",
    to: "2026-07-01",
  });
  expect(() => periodWindow("2026-06", 0)).toThrow(/1 to 24/);
  expect(() => periodWindow("2026-06", 25)).toThrow(/1 to 24/);
});

it("distinguishes partial imports, a covered month with zero spending, and a leap month in progress", () => {
  const prior = monthlyCoverage(
    ["2023-01", "2023-02", "2023-03"],
    [{ from: "2023-02-01", to: "2023-03-19" }],
    "2024-02-29",
  );
  expect(prior.map((month) => month.coveredDays)).toEqual([0, 28, 19]);
  expect(completeCoverage(prior)).toBe(false);
  const history = [{ from: "2024-01-01", to: "2024-03-01" }];
  const current = monthlyCoverage(["2024-02"], history, "2024-02-29");
  expect(current[0]).toMatchObject({
    coveredDays: 28,
    totalDays: 29,
    to: "2024-02-29",
  });
  expect(completeCoverage(current)).toBe(false);
  expect(
    completeCoverage(monthlyCoverage(["2024-02"], history, "2024-03-01")),
  ).toBe(true);
  const spend = {
    spending: 500,
    income: 0,
    netCashFlow: -500,
    categories: [{ id: "gifts", amount: 500 }],
  };
  const zero = { spending: 0, income: 0, netCashFlow: 0, activeMonths: 0 };
  expect(
    yoyComparison(spend, { ...zero, comparable: completeCoverage([prior[0]]) })
      .categories.size,
  ).toBe(0);
  expect(
    yoyComparison(spend, {
      ...zero,
      comparable: completeCoverage([prior[1]]),
    }).categories.get("gifts"),
  ).toEqual({ current: 500, prior: 0, delta: 500, percent: null });
});
