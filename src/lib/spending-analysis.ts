export type Contributions = {
  contributed: number;
  withdrawn: number;
  net: number;
  history_contributed: number;
  history_withdrawn: number;
  history_net: number;
};

export type MonthlyTotals = {
  month: string;
  spending: number;
  income: number;
  investment: number;
  pension: number;
};

type DateRange = { from: string; to: string };

export type MonthCoverage = DateRange & {
  month: string;
  coveredDays: number;
  totalDays: number;
};

// History ranges have inclusive end dates. The current day is still in progress.
export function monthlyCoverage(
  months: string[],
  history: DateRange[],
  today: string,
): MonthCoverage[] {
  return months.map((month) => {
    const { from, to } = monthInclusiveRange(month);
    const totalDays = Number(to.slice(-2));
    let coveredDays = 0;
    for (let day = 1; day <= totalDays; day++) {
      const date = `${month}-${String(day).padStart(2, "0")}`;
      if (
        date < today &&
        history.some((range) => range.from <= date && date <= range.to)
      )
        coveredDays++;
    }
    return { month, from, to, coveredDays, totalDays };
  });
}

export function completeCoverage(coverage: MonthCoverage[]) {
  return (
    coverage.length > 0 &&
    coverage.every((month) => month.coveredDays === month.totalDays)
  );
}

export type PreviousYearSummary = {
  from: string;
  to: string;
  spending: number;
  income: number;
  netCashFlow: number;
  activeMonths: number;
  coverage: MonthCoverage[];
  comparable: boolean;
  categories: Array<{
    id: string;
    amount: number;
  }>;
  monthlyCategories?: Array<{
    month: string;
    id: string;
    amount: number;
  }>;
};

export type MonthlyCategoryBudget = {
  month: string;
  category_id: string;
  budget: number;
};

export function netCashFlow(point: MonthlyTotals) {
  return point.income - point.spending - point.investment - point.pension;
}

export function cumulativeCashFlow(months: MonthlyTotals[]) {
  let total = 0;
  return months.map((point) => ({
    ...point,
    cumulativeNetCashFlow: (total += netCashFlow(point)),
  }));
}

export function earnSpendSummary(months: MonthlyTotals[]) {
  const income = months.reduce((sum, point) => sum + point.income, 0);
  const spending = months.reduce((sum, point) => sum + point.spending, 0);
  const contributions = months.reduce(
    (sum, point) => sum + point.investment + point.pension,
    0,
  );
  const surplus = income - spending;
  const afterContributions = surplus - contributions;
  const activeMonths = months.filter(
    (point) =>
      point.income !== 0 ||
      point.spending !== 0 ||
      point.investment !== 0 ||
      point.pension !== 0,
  ).length;
  return {
    months: months.length,
    activeMonths,
    income,
    spending,
    contributions,
    surplus,
    afterContributions,
    spendingRate: income > 0 ? (spending / income) * 100 : null,
    savingsRate: income > 0 ? (surplus / income) * 100 : null,
  };
}

export type SpendingAnalysis = {
  month: string;
  currency: string;
  from: string;
  to: string;
  months: MonthlyTotals[];
  coverage: MonthCoverage[];
  investment: Contributions;
  pension: Contributions;
  categories: Array<{
    month: string;
    id: string;
    name: string;
    color: string;
    amount: number;
  }>;
  merchants: Array<{
    month: string;
    category_id: string;
    merchant: string;
    amount: number;
    count: number;
  }>;
  merchantTotals: Array<{
    month: string;
    merchant: string;
    amount: number;
    count: number;
  }>;
  previousYear?: PreviousYearSummary;
  budgets?: MonthlyCategoryBudget[];
};

function scopedMerchants(data: SpendingAnalysis, category: string) {
  return category
    ? data.merchants.filter((row) => row.category_id === category)
    : data.merchantTotals;
}

export function analysisBreakdown(
  data: SpendingAnalysis,
  month = "",
  category = "",
) {
  const categories = new Map<
    string,
    { id: string; name: string; color: string; amount: number }
  >();
  for (const row of data.categories) {
    if (month && row.month !== month) continue;
    const total = categories.get(row.id) || { ...row, amount: 0 };
    total.amount += row.amount;
    categories.set(row.id, total);
  }
  const merchants = new Map<string, { amount: number; count: number }>();
  for (const row of scopedMerchants(data, category)) {
    if (month && row.month !== month) continue;
    const current = merchants.get(row.merchant) || { amount: 0, count: 0 };
    current.amount += row.amount;
    current.count += row.count ?? 0;
    merchants.set(row.merchant, current);
  }
  return {
    categories: [...categories.values()].sort((a, b) => b.amount - a.amount),
    merchants: [...merchants]
      .map(([merchant, stats]) => ({
        merchant,
        amount: stats.amount,
        count: stats.count,
      }))
      .sort((a, b) => b.amount - a.amount),
    categoryTrend: data.months.map((point) => ({
      month: point.month,
      amount: data.categories.reduce(
        (sum, row) =>
          sum +
          (row.month === point.month && (!category || row.id === category)
            ? row.amount
            : 0),
        0,
      ),
    })),
  };
}

function medianInteger(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export type TrendBaseline = {
  totalMonths: number;
  activeMonths: number;
  average: number;
  median: number;
  activeAverage: number;
  activeMedian: number;
};

export function trendBaseline(
  points: Array<{ month: string; amount: number }>,
): TrendBaseline {
  const totalMonths = points.length;
  const allValues = points.map((point) => point.amount);
  const activeValues = allValues.filter((value) => value !== 0);
  const total = allValues.reduce((sum, value) => sum + value, 0);
  const activeTotal = activeValues.reduce((sum, value) => sum + value, 0);
  return {
    totalMonths,
    activeMonths: activeValues.length,
    average: totalMonths > 0 ? Math.round(total / totalMonths) : 0,
    median: medianInteger(allValues),
    activeAverage:
      activeValues.length > 0
        ? Math.round(activeTotal / activeValues.length)
        : 0,
    activeMedian: medianInteger(activeValues),
  };
}

export type DeltaMetric = {
  current: number;
  prior: number;
  delta: number;
  percent: number | null;
};

export type YoYInput = {
  spending: number;
  income: number;
  netCashFlow: number;
  categories?: Array<{ id: string; amount: number }>;
};

export type YoYPriorInput = YoYInput & {
  activeMonths?: number;
  comparable?: boolean;
};

export type YoYComparison = {
  hasPriorData: boolean;
  spending: DeltaMetric | null;
  income: DeltaMetric | null;
  netCashFlow: DeltaMetric | null;
  categories: Map<string, DeltaMetric>;
};

function deltaMetric(current: number, prior: number): DeltaMetric {
  const delta = current - prior;
  const percent = prior > 0 ? (delta / prior) * 100 : null;
  return { current, prior, delta, percent };
}

export function yoyComparison(
  current: YoYInput,
  prior: YoYPriorInput | null | undefined,
): YoYComparison {
  if (
    !prior ||
    !(
      prior.comparable ??
      (prior.activeMonths === undefined || prior.activeMonths > 0)
    )
  ) {
    return {
      hasPriorData: false,
      spending: null,
      income: null,
      netCashFlow: null,
      categories: new Map(),
    };
  }
  const currentCategories = new Map<string, number>();
  for (const row of current.categories ?? []) {
    currentCategories.set(
      row.id,
      (currentCategories.get(row.id) ?? 0) + row.amount,
    );
  }
  const priorCategories = new Map<string, number>();
  for (const row of prior.categories ?? []) {
    priorCategories.set(
      row.id,
      (priorCategories.get(row.id) ?? 0) + row.amount,
    );
  }
  const categories = new Map<string, DeltaMetric>();
  for (const id of new Set([
    ...currentCategories.keys(),
    ...priorCategories.keys(),
  ])) {
    categories.set(
      id,
      deltaMetric(currentCategories.get(id) ?? 0, priorCategories.get(id) ?? 0),
    );
  }
  return {
    hasPriorData: true,
    spending: deltaMetric(current.spending, prior.spending),
    income: deltaMetric(current.income, prior.income),
    netCashFlow: deltaMetric(current.netCashFlow, prior.netCashFlow),
    categories,
  };
}

export type BudgetHistoryCell = {
  month: string;
  budget: number | null;
  actual: number;
  variance: number | null;
  status: "within" | "over" | "unbudgeted";
};

export type BudgetHistoryCategory = {
  id: string;
  name: string;
  color: string;
  months: BudgetHistoryCell[];
  budgetedMonths: number;
  withinBudgetMonths: number;
  overBudgetMonths: number;
  totalBudget: number;
  totalActual: number;
  totalVariance: number;
};

export type BudgetHistoryMonth = {
  month: string;
  totalBudget: number;
  totalActual: number;
  variance: number;
  budgetedCategories: number;
  withinBudgetCategories: number;
  overBudgetCategories: number;
  status: "within" | "over" | "unbudgeted";
};

export type BudgetHistorySummary = {
  hasBudgets: boolean;
  months: BudgetHistoryMonth[];
  categories: BudgetHistoryCategory[];
  totals: {
    totalBudget: number;
    totalActual: number;
    totalVariance: number;
    budgetedMonths: number;
    monthsWithinBudget: number;
    overBudgetMonths: number;
    budgetedCells: number;
    withinBudgetCells: number;
    overBudgetCells: number;
  };
};

export function budgetHistorySummary(
  months: Array<string | Pick<MonthlyTotals, "month">>,
  categories: SpendingAnalysis["categories"],
  budgets: MonthlyCategoryBudget[],
  categoryCatalog: Array<{ id: string; name: string; color: string }> = [],
): BudgetHistorySummary {
  const monthKeys = months.map((entry) =>
    typeof entry === "string" ? entry : entry.month,
  );
  const monthSet = new Set(monthKeys);
  const relevantBudgets = budgets.filter((row) => monthSet.has(row.month));
  if (!relevantBudgets.length) {
    return {
      hasBudgets: false,
      months: monthKeys.map((month) => ({
        month,
        totalBudget: 0,
        totalActual: 0,
        variance: 0,
        budgetedCategories: 0,
        withinBudgetCategories: 0,
        overBudgetCategories: 0,
        status: "unbudgeted",
      })),
      categories: [],
      totals: {
        totalBudget: 0,
        totalActual: 0,
        totalVariance: 0,
        budgetedMonths: 0,
        monthsWithinBudget: 0,
        overBudgetMonths: 0,
        budgetedCells: 0,
        withinBudgetCells: 0,
        overBudgetCells: 0,
      },
    };
  }

  const meta = new Map<string, { name: string; color: string }>();
  for (const row of categoryCatalog) {
    meta.set(row.id, { name: row.name, color: row.color });
  }
  for (const row of categories) {
    if (!meta.has(row.id))
      meta.set(row.id, { name: row.name, color: row.color });
  }

  const actualByKey = new Map<string, number>();
  for (const row of categories) {
    if (!monthSet.has(row.month)) continue;
    const key = `${row.id}:${row.month}`;
    actualByKey.set(key, (actualByKey.get(key) ?? 0) + row.amount);
  }

  const budgetByKey = new Map<string, number>();
  const budgetedCategoryIds = new Set<string>();
  for (const row of relevantBudgets) {
    budgetedCategoryIds.add(row.category_id);
    budgetByKey.set(`${row.category_id}:${row.month}`, row.budget);
  }

  const categoryRows: BudgetHistoryCategory[] = [...budgetedCategoryIds]
    .map((id) => {
      const info = meta.get(id) ?? { name: id, color: "var(--muted)" };
      let budgetedMonths = 0;
      let withinBudgetMonths = 0;
      let overBudgetMonths = 0;
      let totalBudget = 0;
      let totalActual = 0;
      const cells: BudgetHistoryCell[] = monthKeys.map((month) => {
        const key = `${id}:${month}`;
        const actual = actualByKey.get(key) ?? 0;
        const budget = budgetByKey.has(key) ? budgetByKey.get(key)! : null;
        if (budget === null) {
          return {
            month,
            budget: null,
            actual,
            variance: null,
            status: "unbudgeted",
          };
        }
        const variance = budget - actual;
        const status = actual <= budget ? "within" : "over";
        budgetedMonths += 1;
        if (status === "within") withinBudgetMonths += 1;
        else overBudgetMonths += 1;
        totalBudget += budget;
        totalActual += actual;
        return { month, budget, actual, variance, status };
      });
      return {
        id,
        name: info.name,
        color: info.color,
        months: cells,
        budgetedMonths,
        withinBudgetMonths,
        overBudgetMonths,
        totalBudget,
        totalActual,
        totalVariance: totalBudget - totalActual,
      };
    })
    .sort(
      (a, b) => b.totalBudget - a.totalBudget || a.name.localeCompare(b.name),
    );

  const monthSummaries: BudgetHistoryMonth[] = monthKeys.map(
    (month, monthIndex) => {
      let totalBudget = 0;
      let totalActual = 0;
      let budgetedCategories = 0;
      let withinBudgetCategories = 0;
      let overBudgetCategories = 0;
      for (const cat of categoryRows) {
        const cell = cat.months[monthIndex];
        if (cell.budget === null) continue;
        budgetedCategories += 1;
        totalBudget += cell.budget;
        totalActual += cell.actual;
        if (cell.status === "within") withinBudgetCategories += 1;
        else overBudgetCategories += 1;
      }
      const status =
        budgetedCategories === 0
          ? "unbudgeted"
          : totalActual <= totalBudget
            ? "within"
            : "over";
      return {
        month,
        totalBudget,
        totalActual,
        variance: totalBudget - totalActual,
        budgetedCategories,
        withinBudgetCategories,
        overBudgetCategories,
        status,
      };
    },
  );

  const totalBudget = categoryRows.reduce((s, r) => s + r.totalBudget, 0);
  const totalActual = categoryRows.reduce((s, r) => s + r.totalActual, 0);
  const budgetedCells = categoryRows.reduce((s, r) => s + r.budgetedMonths, 0);
  const withinBudgetCells = categoryRows.reduce(
    (s, r) => s + r.withinBudgetMonths,
    0,
  );
  const overBudgetCells = categoryRows.reduce(
    (s, r) => s + r.overBudgetMonths,
    0,
  );
  const budgetedMonths = monthSummaries.filter(
    (m) => m.status !== "unbudgeted",
  ).length;
  const monthsWithinBudget = monthSummaries.filter(
    (m) => m.status === "within",
  ).length;
  const overBudgetMonths = monthSummaries.filter(
    (m) => m.status === "over",
  ).length;

  return {
    hasBudgets: true,
    months: monthSummaries,
    categories: categoryRows,
    totals: {
      totalBudget,
      totalActual,
      totalVariance: totalBudget - totalActual,
      budgetedMonths,
      monthsWithinBudget,
      overBudgetMonths,
      budgetedCells,
      withinBudgetCells,
      overBudgetCells,
    },
  };
}

export type MerchantProfile = {
  merchant: string;
  totalSpend: number;
  transactionCount: number;
  averagePurchase: number | null;
  activeMonths: number;
  totalMonths: number;
  monthly: Array<{
    month: string;
    amount: number;
    count: number;
  }>;
};

export function merchantProfile(
  data: SpendingAnalysis,
  merchant: string,
  selectedMonth = "",
  category = "",
): MerchantProfile {
  const rows = scopedMerchants(data, category);
  const monthly = data.months.map((point) => {
    let amount = 0;
    let count = 0;
    for (const row of rows) {
      if (row.merchant === merchant && row.month === point.month) {
        amount += row.amount;
        count += row.count ?? 0;
      }
    }
    return { month: point.month, amount, count };
  });
  const scoped = selectedMonth
    ? monthly.filter((entry) => entry.month === selectedMonth)
    : monthly;
  const totalSpend = scoped.reduce((sum, entry) => sum + entry.amount, 0);
  const transactionCount = scoped.reduce((sum, entry) => sum + entry.count, 0);
  const activeMonths = monthly.filter(
    (entry) => entry.amount !== 0 || entry.count > 0,
  ).length;
  return {
    merchant,
    totalSpend,
    transactionCount,
    averagePurchase:
      transactionCount > 0 ? Math.round(totalSpend / transactionCount) : null,
    activeMonths,
    totalMonths: data.months.length,
    monthly,
  };
}

export function inclusiveEndDate(exclusiveTo: string): string {
  return new Date(new Date(`${exclusiveTo}T12:00:00Z`).getTime() - 86400000)
    .toISOString()
    .slice(0, 10);
}

export function monthInclusiveRange(month: string): {
  from: string;
  to: string;
} {
  const start = new Date(`${month}-01T12:00:00Z`);
  const end = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0),
  );
  return {
    from: `${month}-01`,
    to: end.toISOString().slice(0, 10),
  };
}

export function transactionsDrillThroughUrl(options: {
  from: string;
  to: string;
  currency: string;
  selectedMonth?: string;
  category?: string;
  merchant?: string;
}): string {
  const range = options.selectedMonth
    ? monthInclusiveRange(options.selectedMonth)
    : { from: options.from, to: inclusiveEndDate(options.to) };
  const params = new URLSearchParams({
    from: range.from,
    to: range.to,
    currency: options.currency,
    status: "BOOK",
    kind: "spending",
  });
  if (options.category) params.set("category", options.category);
  if (options.merchant !== undefined)
    params.set("merchantGroup", options.merchant);
  return `/transactions?${params.toString()}`;
}
