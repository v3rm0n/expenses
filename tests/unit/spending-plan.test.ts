import { describe, expect, it } from "vitest";
import {
  emptyPlan,
  copyBillToAnotherMonth,
  nextBillDueDate,
  goalProgress,
  monthTiming,
  spendingOutlook,
  syncedCashBalance,
  type PlanningInputs,
} from "../../src/lib/spending-plan";

const contributions = (net = 0) => ({
  net,
  contributed: Math.max(0, net),
  withdrawn: Math.max(0, -net),
  history_net: net,
  history_contributed: Math.max(0, net),
  history_withdrawn: Math.max(0, -net),
});
function input(overrides: Partial<PlanningInputs> = {}): PlanningInputs {
  return {
    month: "2026-10",
    today: "2026-10-10",
    plan: {
      ...emptyPlan(),
      income: 250000,
      investmentMonthly: 30000,
      pensionMonthly: 15000,
      buffer: 10000,
    },
    spending: 40000,
    income: 250000,
    investment: contributions(10000),
    pension: contributions(5000),
    yearInvestment: 10000,
    yearPension: 5000,
    pending: { spending: 0, investment: 0, pension: 0, outgoing: 0, count: 0 },
    categories: [
      { id: "groceries", name: "Groceries", color: "green", amount: 40000 },
    ],
    ...overrides,
  };
}

describe("spending outlook", () => {
  it("separates living surplus from contributions and reserves only the goal still needed", () => {
    const result = spendingOutlook(input());
    expect(result.surplus).toBe(210000);
    expect(result.afterContributions).toBe(195000);
    expect(result.investment.remaining).toBe(20000);
    expect(result.pension.remaining).toBe(10000);
    expect(result.spendingLimit).toBe(195000);
    expect(result.allowance).toBe(155000);
  });
  it("counts pending payments once, including contributions already on their way", () => {
    const result = spendingOutlook(
      input({
        pending: {
          spending: 2000,
          investment: 25000,
          pension: 5000,
          outgoing: 33000,
          count: 3,
        },
      }),
    );
    expect(result.investment.remaining).toBe(0);
    expect(result.pension.remaining).toBe(5000);
    expect(result.spendingLimit).toBe(190000);
    expect(result.allowance).toBe(148000);
    expect(result.forecastSpending).toBe(126000);
  });
  it("does not extrapolate paid bills, pending bills, or fixed categories twice", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        spending: 100000,
        categories: [
          ...base.categories,
          { id: "housing", name: "Housing", color: "blue", amount: 60000 },
        ],
        pending: {
          spending: 3000,
          investment: 0,
          pension: 0,
          outgoing: 3000,
          count: 1,
        },
        plan: {
          ...base.plan,
          budgets: [{ categoryId: "housing", amount: 60000, flexible: false }],
          bills: [
            {
              id: "paid",
              name: "Rent",
              amount: 60000,
              dueDay: 1,
              status: "paid",
              categoryId: "housing",
            },
            {
              id: "pending",
              name: "Pending bill",
              amount: 3000,
              dueDay: 10,
              status: "pending",
              categoryId: null,
            },
            {
              id: "unpaid",
              name: "Electricity",
              amount: 2000,
              dueDay: 20,
              status: "unpaid",
              categoryId: "housing",
            },
          ],
        },
      }),
    );
    expect(result.forecastSpending).toBe(189000);
    expect(result.unpaidTotal).toBe(2000);
    expect(
      result.categories.find((row) => row.id === "housing")?.projected,
    ).toBe(62000);
  });
  it("counts fixed bills and occasional purchases once without a configured plan", () => {
    const result = spendingOutlook(
      input({
        month: "2026-11",
        today: "2026-11-12",
        plan: emptyPlan(),
        spending: 200000,
        categories: [
          { id: "housing", name: "Housing", color: "", amount: 100000 },
          { id: "utilities", name: "Utilities", color: "", amount: 10000 },
          { id: "travel", name: "Travel", color: "", amount: 50000 },
          { id: "groceries", name: "Groceries", color: "", amount: 40000 },
        ],
        pending: {
          spending: 2000,
          investment: 0,
          pension: 0,
          outgoing: 2000,
          count: 1,
        },
      }),
    );
    expect(result.variableSpent).toBe(40000);
    expect(result.variableRemaining).toBe(60000);
    expect(result.forecastSpending).toBe(262000);
    expect(result.excludedFromPace).toBe(160000);
    expect(result.categories.find((c) => c.id === "housing")?.projected).toBe(
      100000,
    );
    expect(result.categories.find((c) => c.id === "travel")?.projected).toBe(
      50000,
    );
  });
  it("projects uncategorized spending at daily pace unless marked one-off", () => {
    const result = spendingOutlook(
      input({
        month: "2026-11",
        today: "2026-11-10",
        plan: emptyPlan(),
        spending: 30000,
        categories: [
          {
            id: "uncategorized",
            name: "Uncategorized",
            color: "",
            amount: 30000,
            oneOffAmount: 10000,
          },
        ],
      }),
    );
    expect(result.variableSpent).toBe(20000);
    expect(result.variableRemaining).toBe(40000);
    expect(result.forecastSpending).toBe(70000);
  });
  it("uses fresh, eligible bank balances and reserves pending cash only for booked balances", () => {
    const now = Date.parse("2026-11-10T12:00:00Z");
    const wallet = {
      source: "bank",
      ignored: false,
      currency: "EUR",
      linked: true,
      consent_active: true,
      balance_refreshed_at: new Date(now).toISOString(),
      balance_error: null,
      pending_outgoing: 2000,
    };
    const booked = {
      balance_type: "CLBD",
      balance_amount: { amount: "100.00", currency: "EUR" },
    };
    const available = {
      balance_type: "ITAV",
      balance_amount: { amount: "80.00", currency: "EUR" },
    };
    expect(syncedCashBalance([], "EUR", now).amount).toBeNull();
    const result = syncedCashBalance(
      [
        { ...wallet, balance: { balances: [available, booked] } },
        { ...wallet, balance: { balances: [available] } },
        { ...wallet, balance: { balances: [booked] }, linked: false },
        { ...wallet, balance: { balances: [booked] }, consent_active: false },
        { ...wallet, balance: { balances: [booked] }, ignored: true },
        { ...wallet, balance: { balances: [booked] }, currency: "USD" },
        {
          ...wallet,
          balance: { balances: [booked] },
          balance_refreshed_at: "2026-11-07",
        },
        {
          ...wallet,
          balance: { balances: [booked] },
          balance_error: "Refresh failed",
        },
        {
          ...wallet,
          balance: { balances: [booked] },
          balance_refreshed_at: null,
        },
      ],
      "EUR",
      now,
    );
    expect(result).toEqual({
      amount: 18000,
      pendingOutgoing: 2000,
      included: 2,
      available: 1,
      inactive: 2,
      stale: 1,
      missing: 2,
      refreshedAt: wallet.balance_refreshed_at,
    });
  });
  it("does not let a paid bill without a category cancel everyday spending", () => {
    const rent = {
      id: "rent",
      name: "Rent",
      amount: 80000,
      dueDay: 1,
      status: "paid" as const,
      categoryId: null,
    };
    const result = spendingOutlook(
      input({
        month: "2026-11",
        today: "2026-11-12",
        plan: { ...emptyPlan(), bills: [rent] },
        spending: 120000,
        categories: [
          { id: "housing", name: "Housing", color: "", amount: 80000 },
          { id: "groceries", name: "Groceries", color: "", amount: 30000 },
          { id: "restaurants", name: "Restaurants", color: "", amount: 10000 },
        ],
      }),
    );
    expect(result.variableSpent).toBe(40000);
    expect(result.variableRemaining).toBe(60000);
    // The manual status has no payment allocation to exclude.
    const inGroceries = spendingOutlook(
      input({
        month: "2026-11",
        today: "2026-11-12",
        plan: { ...emptyPlan(), bills: [{ ...rent, amount: 10000 }] },
        spending: 60000,
        categories: [
          { id: "groceries", name: "Groceries", color: "", amount: 50000 },
          { id: "restaurants", name: "Restaurants", color: "", amount: 10000 },
        ],
      }),
    );
    expect(inGroceries.variableSpent).toBe(60000);
  });
  it("does not repeat one-off purchases even when a category explicitly uses daily pace", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        spending: 60000,
        categories: [
          {
            id: "groceries",
            name: "Groceries",
            color: "",
            amount: 60000,
            oneOffAmount: 20000,
          },
        ],
        plan: {
          ...base.plan,
          budgets: [
            { categoryId: "groceries", amount: 100000, flexible: true },
          ],
        },
      }),
    );
    expect(result.variableSpent).toBe(40000);
    expect(result.forecastSpending).toBe(144000);
    expect(result.categories[0].projected).toBe(144000);
    expect(result.surplus).toBe(190000);
  });
  it("honors explicit category pace overrides and counts unpaid bills once", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        spending: 60000,
        categories: [
          { id: "groceries", name: "Groceries", color: "", amount: 40000 },
          { id: "travel", name: "Travel", color: "", amount: 20000 },
        ],
        plan: {
          ...base.plan,
          budgets: [
            { categoryId: "groceries", amount: 40000, flexible: false },
            { categoryId: "travel", amount: 50000, flexible: true },
          ],
          bills: [
            {
              id: "unpaid",
              name: "Rent",
              categoryId: "housing",
              status: "unpaid",
              dueDay: 20,
              amount: 50000,
            },
          ],
        },
      }),
    );
    expect(result.variableSpent).toBe(20000);
    expect(result.forecastSpending).toBe(152000);
    expect(result.categories.find((c) => c.id === "groceries")?.projected).toBe(
      40000,
    );
  });
  it("reconciles category projections to the headline and leaves completed months unchanged", () => {
    const categories = ["groceries", "restaurants", "transport"].map((id) => ({
      id,
      name: id,
      color: "",
      amount: 101,
    }));
    const result = spendingOutlook(input({ spending: 303, categories }));
    expect(result.categories.reduce((sum, c) => sum + c.projected, 0)).toBe(
      result.forecastSpending,
    );
    const past = spendingOutlook(
      input({ month: "2026-09", spending: 303, categories }),
    );
    expect(past.forecastSpending).toBe(303);
    expect(past.variableRemaining).toBe(0);
  });
  it("checks cash before payday separately, without assuming future income has arrived", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        pending: {
          spending: 2000,
          investment: 0,
          pension: 0,
          outgoing: 5000,
          count: 2,
        },
        plan: {
          ...base.plan,
          cashBalance: 20000,
          nextPayday: "2026-10-20",
          bills: [
            {
              id: "early",
              name: "Bill before payday",
              amount: 10000,
              dueDay: 15,
              status: "unpaid",
              categoryId: null,
            },
            {
              id: "late",
              name: "Later bill",
              amount: 30000,
              dueDay: 25,
              status: "unpaid",
              categoryId: null,
            },
          ],
        },
      }),
    );
    expect(result.cashBeforePayday).toBe(-5000);
    expect(result.billsBeforePayday.map((bill) => bill.id)).toEqual(["early"]);
    expect(result.allowance).toBe(113000);
  });
  it("honors a zero spending cap and reports deficits without a negative daily allowance", () => {
    const base = input();
    const result = spendingOutlook(
      input({ plan: { ...base.plan, spendingLimit: 0 } }),
    );
    expect(result.allowance).toBe(-40000);
    expect(result.dailyAllowance).toBe(0);
    expect(result.forecastOverrun).toBe(124000);
  });
  it("includes today in the daily allowance, so the last day still has one", () => {
    const lastDay = spendingOutlook(input({ today: "2026-10-31" }));
    expect(lastDay.allowanceDays).toBe(1);
    expect(lastDay.dailyAllowance).toBe(lastDay.allowance);
    const midMonth = spendingOutlook(input({ today: "2026-10-10" }));
    expect(midMonth.allowanceDays).toBe(22);
    expect(midMonth.dailyAllowance).toBe(Math.floor(midMonth.allowance! / 22));
  });
  it("reserves all recorded bills when the previously entered payday has passed", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        plan: {
          ...base.plan,
          cashBalance: 20000,
          nextPayday: "2026-10-01",
          bills: [
            {
              id: "later",
              name: "Bill",
              amount: 5000,
              dueDay: 15,
              status: "unpaid",
              categoryId: null,
            },
          ],
        },
      }),
    );
    expect(result.cashBeforePayday).toBe(5000);
    expect(result.billsBeforePayday).toHaveLength(1);
  });
  it("does not fabricate income or liquidity when inputs are missing", () => {
    const result = spendingOutlook(input({ plan: emptyPlan(), income: 0 }));
    expect(result.allowance).toBeNull();
    expect(result.forecastRemaining).toBeNull();
    expect(result.cashBeforePayday).toBeNull();
  });
  it("does not apply today's pending payments or pace to a completed month", () => {
    const result = spendingOutlook(
      input({
        month: "2026-09",
        pending: {
          spending: 10000,
          investment: 10000,
          pension: 10000,
          outgoing: 30000,
          count: 3,
        },
      }),
    );
    expect(result.status).toBe("past");
    expect(result.forecastSpending).toBe(40000);
    expect(result.dailyAllowance).toBeNull();
    expect(result.cashBeforePayday).toBeNull();
    expect(result.investment.remaining).toBe(20000);
  });
  it("uses received income for completed months rather than an unfulfilled income expectation", () => {
    const result = spendingOutlook(input({ month: "2026-09", income: 30000 }));
    expect(result.incomeBasis).toBe(30000);
    expect(result.allowance).toBe(-65000);
  });
  it("handles refunds and rounds month-end bill dates in leap years", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        month: "2028-02",
        today: "2028-02-10",
        spending: -2000,
        plan: {
          ...base.plan,
          bills: [
            {
              id: "month-end",
              name: "Bill",
              amount: 10000,
              dueDay: 31,
              status: "unpaid",
              categoryId: null,
            },
          ],
        },
      }),
    );
    expect(result.forecastSpending).toBe(8000);
    expect(result.unpaidBills[0].date).toBe("2028-02-29");
    expect(monthTiming("2028-02", "2028-02-29").remainingDays).toBe(0);
  });
  it("reserves quarterly and yearly amounts only in due months and clamps month-end dates", () => {
    const quarterly = {
      id: "quarterly",
      name: "Quarterly",
      cadence: "quarterly" as const,
      dueMonth: "2027-11",
      dueDay: 31,
      amount: 9000,
      status: "unpaid" as const,
      categoryId: null,
    };
    const annual = {
      ...quarterly,
      id: "annual",
      name: "Annual",
      cadence: "yearly" as const,
      dueMonth: "2028-02",
      amount: 12000,
    };
    const plan = {
      ...emptyPlan(),
      bills: [quarterly, annual],
      spendingLimit: 50000,
      cashBalance: 50000,
    };
    const forecast = (month: string) =>
      spendingOutlook(
        input({
          plan,
          month,
          today: `${month}-10`,
          spending: 0,
          categories: [],
        }),
      );
    expect(forecast("2027-08").unpaidTotal).toBe(0);
    expect(forecast("2027-11").unpaidBills.map((bill) => bill.date)).toEqual([
      "2027-11-30",
    ]);
    expect(forecast("2027-12").unpaidTotal).toBe(0);
    expect(forecast("2028-01").unpaidTotal).toBe(0);
    const february = forecast("2028-02");
    expect(february.unpaidBills.map((bill) => bill.date)).toEqual([
      "2028-02-29",
      "2028-02-29",
    ]);
    expect(february.unpaidTotal).toBe(21000);
    expect(february.cashBeforePayday).toBe(29000);
    expect(february.allowance).toBe(29000);
    expect(forecast("2028-05").unpaidTotal).toBe(9000);
    expect(nextBillDueDate(quarterly, "2027-12")).toBe("2028-02-29");
    expect(nextBillDueDate(annual, "2028-02", true)).toBe("2029-02-28");
    expect(
      copyBillToAnotherMonth({
        ...annual,
        status: "paid",
        paymentId: "booked",
        rejectedPaymentIds: ["rejected"],
      }),
    ).toEqual({ ...annual, paymentId: null, rejectedPaymentIds: [] });
  });

  it("projects only the remainder of booked allocations after exact pace exclusions", () => {
    const result = spendingOutlook(
      input({
        month: "2026-04",
        today: "2026-04-10",
        spending: 12000,
        categories: [
          {
            id: "transport",
            name: "Transport",
            color: "",
            amount: 12000,
            excludedPaceAmount: 9000,
          },
        ],
      }),
    );
    expect(result.variableSpent).toBe(3000);
    expect(result.variableRemaining).toBe(6000);
    expect(result.categories[0].projected).toBe(18000);
  });

  it("uses annual catch-up pace and reverses progress when contributions are returned", () => {
    const goal = goalProgress("2026-10", 10000, 120000, -5000, 85000);
    expect(goal.target).toBe(10000);
    expect(goal.remaining).toBe(15000);
    expect(goal.monthlyPercent).toBe(0);
    const behind = goalProgress("2026-12", 10000, 120000, 10000, 50000);
    expect(behind.target).toBe(80000);
    expect(behind.remaining).toBe(70000);
  });

  it("preserves optional bill match fields without changing outlook math", () => {
    const base = input();
    const result = spendingOutlook(
      input({
        plan: {
          ...base.plan,
          bills: [
            {
              id: "auto-paid",
              name: "StreamBox",
              amount: 1299,
              dueDay: 5,
              status: "paid",
              categoryId: "subscriptions",
              matchMerchant: "StreamBox",
              matchPattern: null,
            },
            {
              id: "still-unpaid",
              name: "CityFiber",
              amount: 3500,
              dueDay: 18,
              status: "unpaid",
              categoryId: "utilities",
              matchMerchant: "CityFiber",
              matchPattern: "fiber",
            },
          ],
        },
      }),
    );
    expect(result.unpaidBills.map((bill) => bill.id)).toEqual(["still-unpaid"]);
    expect(result.unpaidTotal).toBe(3500);
  });
});
