import type { Contributions, MonthlyTotals } from "./spending-analysis";
import { parseMoney, prorate } from "./money";
import type {
  BillMatchResult,
  BillPayment,
  RecurringCadence,
} from "./recurring";

export const billCadenceMonths: Record<RecurringCadence, number> = {
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

export type SpendingPlanBill = {
  id: string;
  name: string;
  amount: number;
  dueDay: number;
  status: "unpaid" | "pending" | "paid";
  categoryId: string | null;
  cadence?: RecurringCadence;
  dueMonth?: string | null;
  paymentId?: string | null;
  rejectedPaymentIds?: string[];
  matchMerchant?: string | null;
  matchPattern?: string | null;
};

export type SpendingPlan = {
  income: number | null;
  spendingLimit: number | null;
  buffer: number;
  investmentMonthly: number;
  pensionMonthly: number;
  investmentAnnual: number;
  pensionAnnual: number;
  cashBalance: number | null;
  nextPayday: string | null;
  budgets: { categoryId: string; amount: number; flexible: boolean }[];
  bills: SpendingPlanBill[];
};

export type SpendingPlanRevisions = { monthly: string; annual: string };
export type SpendingPlanSnapshot = {
  plan: SpendingPlan;
  revisions: SpendingPlanRevisions;
  saved: boolean;
  inheritedFrom: string | null;
  cashUpdatedAt: string | null;
};

export const emptyPlan = (): SpendingPlan => ({
  income: null,
  spendingLimit: null,
  buffer: 0,
  investmentMonthly: 0,
  pensionMonthly: 0,
  investmentAnnual: 0,
  pensionAnnual: 0,
  cashBalance: null,
  nextPayday: null,
  budgets: [],
  bills: [],
});

export function copyBillToAnotherMonth(
  bill: SpendingPlanBill,
): SpendingPlanBill {
  return { ...bill, status: "unpaid", paymentId: null, rejectedPaymentIds: [] };
}

function monthIndex(month: string) {
  const [year, number] = month.split("-").map(Number);
  return year * 12 + number - 1;
}

type BillSchedule = Pick<SpendingPlanBill, "cadence" | "dueMonth" | "dueDay">;

export function billDueDate(bill: BillSchedule, month: string) {
  const interval = billCadenceMonths[bill.cadence ?? "monthly"];
  if (interval > 1) {
    if (!bill.dueMonth) return null;
    const elapsed = monthIndex(month) - monthIndex(bill.dueMonth);
    if (elapsed < 0 || elapsed % interval !== 0) return null;
  }
  const day = Math.min(bill.dueDay, monthTiming(month, `${month}-01`).days);
  return `${month}-${String(day).padStart(2, "0")}`;
}

export function nextBillDueDate(
  bill: BillSchedule,
  month: string,
  skipMonth = false,
) {
  const interval = billCadenceMonths[bill.cadence ?? "monthly"];
  const from = monthIndex(month) + Number(skipMonth);
  const anchor = interval === 1 ? from : monthIndex(bill.dueMonth || month);
  const next =
    anchor + Math.max(0, Math.ceil((from - anchor) / interval)) * interval;
  const year = String(Math.floor(next / 12)).padStart(4, "0");
  const number = String((next % 12) + 1).padStart(2, "0");
  return billDueDate(bill, `${year}-${number}`);
}

export function monthTiming(month: string, today: string) {
  const [year, number] = month.split("-").map(Number);
  const days = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const status =
    month < today.slice(0, 7)
      ? "past"
      : month > today.slice(0, 7)
        ? "future"
        : "current";
  const elapsed =
    status === "past"
      ? days
      : status === "future"
        ? 0
        : Number(today.slice(8, 10));
  return { status, days, elapsed, remainingDays: days - elapsed };
}

export function goalProgress(
  month: string,
  monthly: number,
  annual: number,
  net: number,
  yearNet: number,
  pending = 0,
) {
  const monthsLeft = 13 - Number(month.slice(5, 7));
  const target = Math.max(
    monthly,
    annual > 0
      ? Math.max(0, Math.ceil((annual - (yearNet - net)) / monthsLeft))
      : 0,
  );
  return {
    target,
    net,
    yearNet,
    annual,
    pending,
    remaining: Math.max(0, target - net - pending),
    annualRemaining: Math.max(0, annual - yearNet),
    monthlyPercent:
      target > 0 ? Math.max(0, Math.min(100, (net / target) * 100)) : 0,
    annualPercent:
      annual > 0 ? Math.max(0, Math.min(100, (yearNet / annual) * 100)) : 0,
  };
}

// Unconfigured occasional categories are counted once, rather than assumed to
// recur daily. A saved flexible budget explicitly overrides these defaults.
export function projectsDailyPace(categoryId: string): boolean {
  return [
    "groceries",
    "sweets",
    "restaurants",
    "transport",
    "household",
    "personal_care",
    "alcohol",
    "deposits",
    "uncategorized",
  ].includes(categoryId);
}

export type PlanCategory = {
  id: string;
  name: string;
  color: string;
  amount: number;
  oneOffAmount?: number;
  excludedPaceAmount?: number;
};
export type PlanningInputs = {
  month: string;
  today: string;
  plan: SpendingPlan;
  spending: number;
  income: number;
  investment: Contributions;
  pension: Contributions;
  yearInvestment: number;
  yearPension: number;
  pending: {
    spending: number;
    investment: number;
    pension: number;
    outgoing: number;
    count: number;
  };
  categories: PlanCategory[];
  // A derived bank balance covers only the wallets with usable balances.
  cashPendingOutgoing?: number;
};

export function spendingOutlook(input: PlanningInputs) {
  const { plan, pending } = input;
  const timing = monthTiming(input.month, input.today);
  const activePending =
    timing.status === "current"
      ? pending
      : { spending: 0, investment: 0, pension: 0, outgoing: 0, count: 0 };
  const investment = goalProgress(
    input.month,
    plan.investmentMonthly,
    plan.investmentAnnual,
    input.investment.net,
    input.yearInvestment,
    activePending.investment,
  );
  const pension = goalProgress(
    input.month,
    plan.pensionMonthly,
    plan.pensionAnnual,
    input.pension.net,
    input.yearPension,
    activePending.pension,
  );
  const unpaidBills =
    timing.status === "past"
      ? []
      : plan.bills
          .flatMap((bill) => {
            const date = billDueDate(bill, input.month);
            return bill.status === "unpaid" && date ? [{ ...bill, date }] : [];
          })
          .sort((a, b) => a.date.localeCompare(b.date));
  const unpaidTotal = unpaidBills.reduce((sum, bill) => sum + bill.amount, 0);
  const paceCategories = input.categories.map((category) => {
    const budget = plan.budgets.find((row) => row.categoryId === category.id);
    const flexible = budget?.flexible ?? projectsDailyPace(category.id);
    const excluded = category.excludedPaceAmount ?? category.oneOffAmount ?? 0;
    return {
      ...category,
      flexible,
      budget: budget?.amount ?? null,
      pace: flexible ? Math.max(0, category.amount - excluded) : 0,
    };
  });
  const variableSpent = Math.max(
    0,
    Math.min(
      paceCategories.reduce((sum, row) => sum + row.pace, 0),
      input.spending,
    ),
  );
  const variableRemaining =
    timing.status === "current" && timing.elapsed > 0
      ? Math.round((variableSpent / timing.elapsed) * timing.remainingDays)
      : 0;
  const forecastSpending =
    input.spending + activePending.spending + unpaidTotal + variableRemaining;
  const incomeBasis =
    timing.status === "past"
      ? input.income
      : plan.income !== null
        ? Math.max(plan.income, input.income)
        : input.income > 0
          ? input.income
          : null;
  const reservedContributions =
    input.investment.net +
    activePending.investment +
    investment.remaining +
    input.pension.net +
    activePending.pension +
    pension.remaining;
  const affordableLimit =
    incomeBasis === null
      ? null
      : incomeBasis - reservedContributions - plan.buffer;
  const spendingLimit =
    affordableLimit === null
      ? plan.spendingLimit
      : plan.spendingLimit === null
        ? affordableLimit
        : Math.min(affordableLimit, plan.spendingLimit);
  const allowance =
    spendingLimit === null
      ? null
      : spendingLimit - input.spending - activePending.spending - unpaidTotal;
  const forecastRemaining =
    incomeBasis === null
      ? null
      : incomeBasis - forecastSpending - reservedContributions - plan.buffer;
  const allowanceDays =
    timing.status === "current"
      ? timing.remainingDays + 1
      : timing.status === "future"
        ? timing.days
        : 0;
  const forecastOverrun =
    spendingLimit === null
      ? null
      : Math.max(0, forecastSpending - spendingLimit);
  const payday =
    plan.nextPayday && plan.nextPayday >= input.today ? plan.nextPayday : null;
  const billsBeforePayday = unpaidBills.filter(
    (bill) => !payday || bill.date < payday,
  );
  const cashBeforePayday =
    timing.status === "current" && plan.cashBalance !== null
      ? plan.cashBalance -
        (input.cashPendingOutgoing ?? activePending.outgoing) -
        billsBeforePayday.reduce((sum, bill) => sum + bill.amount, 0) -
        plan.buffer
      : null;
  const remainingShares = prorate(
    paceCategories.map((row) => row.pace),
    variableRemaining,
  );
  const categories = paceCategories
    .map(({ pace, ...category }, index) => {
      const unpaid = unpaidBills
        .filter((bill) => bill.categoryId === category.id)
        .reduce((sum, bill) => sum + bill.amount, 0);
      const projected = category.amount + unpaid + remainingShares[index];
      return {
        ...category,
        projected,
        overrun:
          category.budget !== null
            ? Math.max(0, projected - category.budget)
            : 0,
      };
    })
    .sort(
      (a, b) =>
        b.overrun - a.overrun ||
        Number(b.flexible) - Number(a.flexible) ||
        b.amount - a.amount,
    );
  return {
    ...timing,
    investment,
    pension,
    unpaidBills,
    unpaidTotal,
    billsBeforePayday,
    cashBeforePayday,
    incomeBasis,
    spendingLimit,
    allowance,
    // Today's purchases are already recorded, so what remains can still be
    // spent today as well as on the days after it.
    allowanceDays,
    dailyAllowance:
      allowance === null || allowanceDays === 0
        ? null
        : Math.floor(Math.max(0, allowance) / allowanceDays),
    forecastSpending,
    variableSpent,
    variableRemaining,
    excludedFromPace: input.spending - variableSpent,
    forecastRemaining,
    forecastOverrun,
    surplus: input.income - input.spending,
    afterContributions:
      input.income - input.spending - input.investment.net - input.pension.net,
    categories,
  };
}

export type AccountBalanceSnapshot = {
  source: string;
  ignored: boolean;
  currency: string | null;
  linked: boolean;
  consent_active: boolean;
  balance_refreshed_at: Date | string | null;
  balance_error: string | null;
  pending_outgoing: number;
  balance?: {
    balances?: Array<{
      balance_type?: string;
      balance_amount?: { amount?: string; currency?: string };
    }>;
  } | null;
};

const BALANCE_PRIORITY = ["ITBD", "CLBD", "ITAV", "CLAV"] as const;
const BALANCE_MAX_AGE_MS = 48 * 3600000;

export function syncedCashBalance(
  accounts: AccountBalanceSnapshot[],
  currency: string,
  now = Date.now(),
) {
  let total = 0;
  let pendingOutgoing = 0;
  let included = 0;
  let available = 0;
  let inactive = 0;
  let stale = 0;
  let missing = 0;
  let oldestRefresh = now;
  for (const account of accounts) {
    if (account.source !== "bank" || account.ignored) continue;
    if (
      account.currency &&
      ![currency, "XXX"].includes(account.currency.toUpperCase())
    )
      continue;
    if (!account.linked || !account.consent_active) {
      inactive++;
      continue;
    }
    const refreshed = account.balance_refreshed_at
      ? new Date(account.balance_refreshed_at).getTime()
      : null;
    if (refreshed !== null && now - refreshed > BALANCE_MAX_AGE_MS) {
      stale++;
      continue;
    }
    const balances = account.balance?.balances;
    if (
      account.balance_error ||
      refreshed === null ||
      !Array.isArray(balances)
    ) {
      missing++;
      continue;
    }
    const match = BALANCE_PRIORITY.flatMap((type) =>
      balances.flatMap((balance) => {
        if (
          balance?.balance_type !== type ||
          typeof balance.balance_amount?.currency !== "string" ||
          balance.balance_amount.currency.toUpperCase() !== currency ||
          typeof balance.balance_amount.amount !== "string"
        )
          return [];
        try {
          return [
            {
              type,
              amount: parseMoney(balance.balance_amount.amount, currency),
            },
          ];
        } catch {
          return [];
        }
      }),
    )[0];
    if (!match) {
      missing++;
      continue;
    }
    total += match.amount;
    included++;
    oldestRefresh = Math.min(oldestRefresh, refreshed);
    if (match.type === "ITBD" || match.type === "CLBD")
      pendingOutgoing += account.pending_outgoing;
    else available++;
  }
  return {
    amount: included ? total : null,
    pendingOutgoing,
    included,
    available,
    inactive,
    stale,
    missing,
    refreshedAt: included ? new Date(oldestRefresh).toISOString() : null,
  };
}

export type FinancialOverview = PlanningInputs &
  SpendingPlanSnapshot & {
    cashBalanceSource?: "manual" | "bank" | null;
    bankCash?: ReturnType<typeof syncedCashBalance> | null;
    billMatches: BillMatchResult[];
    billPayments: BillPayment[];
    trend: MonthlyTotals[];
    comparison: { spending: number; months: number } | null;
    uncategorized: { count: number; amount: number };
    unallocatedCash: number;
    outlook: ReturnType<typeof spendingOutlook>;
  };
