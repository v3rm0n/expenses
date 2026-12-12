import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  emptyPlan,
  spendingOutlook,
  syncedCashBalance,
  monthTiming,
  copyBillToAnotherMonth,
  type AccountBalanceSnapshot,
  type SpendingPlan,
  type SpendingPlanRevisions,
  type SpendingPlanSnapshot,
  type FinancialOverview,
  type PlanCategory,
} from "../lib/spending-plan";
import { dateInTimeZone } from "../lib/dates";
import { validDate } from "../lib/money";
import {
  eligibleBillPayments,
  matchBillsToTransactions,
  recurringCadences,
} from "../lib/recurring";
import { pool, query, transaction, type DB } from "./db";
import { config } from "./config";
import {
  contributionTotals,
  dateWindow,
  monthlyTrend,
  pendingTransactionDate,
} from "./reporting";
import { AppError } from "./errors";
import { journalVisible, transactionVisible } from "./account-visibility";
import { monthBillMatchTransactions } from "./recurring";

const amount = z.number().int().min(0).max(1_000_000_000_000);
const category = z
  .string()
  .regex(/^[\w-]{1,100}$/)
  .refine(
    (value) => !["investments", "pension"].includes(value),
    "Use contribution targets for investments and pensions.",
  );
export const spendingPlanSchema = z
  .object({
    income: amount.nullable(),
    spendingLimit: amount.nullable(),
    buffer: amount,
    investmentMonthly: amount,
    pensionMonthly: amount,
    investmentAnnual: amount,
    pensionAnnual: amount,
    cashBalance: z
      .number()
      .int()
      .min(-1_000_000_000_000)
      .max(1_000_000_000_000)
      .nullable(),
    nextPayday: z
      .string()
      .refine((value) => {
        try {
          validDate(value);
          return true;
        } catch {
          return false;
        }
      }, "Enter a valid payday.")
      .nullable(),
    budgets: z
      .array(
        z
          .object({ categoryId: category, amount, flexible: z.boolean() })
          .strict(),
      )
      .max(100),
    bills: z
      .array(
        z
          .object({
            id: z.uuid(),
            name: z.string().trim().min(1).max(100),
            amount: amount.positive(),
            dueDay: z.number().int().min(1).max(31),
            cadence: z.enum(recurringCadences).optional(),
            dueMonth: z
              .string()
              .regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
              .nullable()
              .optional()
              .describe(
                "First due month (YYYY-MM) for quarterly and yearly bills.",
              ),
            status: z.enum(["unpaid", "pending", "paid"]),
            categoryId: category.nullable(),
            paymentId: z
              .uuid()
              .nullable()
              .optional()
              .describe("Owner-confirmed payment for this month's bill."),
            rejectedPaymentIds: z
              .array(z.uuid())
              .optional()
              .describe("Payments rejected as matches for this month's bill."),
            matchMerchant: z
              .string()
              .trim()
              .max(200)
              .transform((value) => value || null)
              .nullable()
              .optional(),
            matchPattern: z
              .string()
              .trim()
              .max(200)
              .transform((value) => value || null)
              .nullable()
              .optional(),
          })
          .strict()
          .refine(
            (bill) =>
              !bill.cadence || bill.cadence === "monthly" || bill.dueMonth,
            {
              path: ["dueMonth"],
              message: "Choose the first due month for this bill.",
            },
          ),
      )
      .max(100),
  })
  .strict()
  .superRefine((plan, ctx) => {
    if (
      new Set(plan.budgets.map((row) => row.categoryId)).size !==
      plan.budgets.length
    )
      ctx.addIssue({
        code: "custom",
        message: "Each category can have one budget.",
        path: ["budgets"],
      });
    if (new Set(plan.bills.map((row) => row.id)).size !== plan.bills.length)
      ctx.addIssue({
        code: "custom",
        message: "Bills must have unique IDs.",
        path: ["bills"],
      });
    const confirmedPayments = plan.bills.flatMap((bill) =>
      bill.paymentId ? [bill.paymentId.toLowerCase()] : [],
    );
    if (new Set(confirmedPayments).size !== confirmedPayments.length)
      ctx.addIssue({
        code: "custom",
        message: "A payment can be linked to only one bill.",
        path: ["bills"],
      });
  });

type PlanSetting = {
  key: string;
  payload: string;
  value: {
    plan?: Partial<SpendingPlan>;
    cashUpdatedAt?: string | null;
    investmentAnnual?: number;
    pensionAnnual?: number;
  };
};

function planRevision(key: string, setting?: PlanSetting) {
  return createHash("sha256")
    .update(JSON.stringify([key, setting?.key, setting?.payload]))
    .digest("hex");
}

export async function loadSpendingPlan(
  month: string,
  currency: string,
  db: DB = pool,
): Promise<SpendingPlanSnapshot> {
  dateWindow(month);
  const prefix = `spending-plan:${currency}:`;
  const currentKey = prefix + month;
  const annualKey = `annual-goals:${currency}:${month.slice(0, 4)}`;
  // Read the chosen month (or its predecessor) and the annual targets in one snapshot.
  const rows = await query<PlanSetting>(
    `SELECT key,value,value::text AS payload FROM settings WHERE key=$3
     UNION ALL
     (SELECT key,value,value::text AS payload FROM settings
      WHERE key LIKE $1 AND key <= $2 ORDER BY key DESC LIMIT 1)`,
    [`${prefix}%`, currentKey, annualKey],
    db,
  );
  const source = rows.find((row) => row.key.startsWith(prefix));
  const monthly = source?.key === currentKey ? source : undefined;
  const annual = rows.find((row) => row.key === annualKey);
  const inherited = monthly ? undefined : source;
  const inheritedPlan = inherited?.value?.plan
    ? {
        ...inherited.value.plan,
        cashBalance: null,
        nextPayday: null,
        bills: (inherited.value.plan.bills || []).map(copyBillToAnotherMonth),
      }
    : undefined;
  const plan: SpendingPlan = {
    ...emptyPlan(),
    ...(monthly ? monthly.value.plan : inheritedPlan),
  };
  plan.investmentAnnual =
    annual?.value.investmentAnnual ?? plan.investmentAnnual;
  plan.pensionAnnual = annual?.value.pensionAnnual ?? plan.pensionAnnual;
  return {
    plan,
    revisions: {
      monthly: planRevision(currentKey, source),
      annual: planRevision(annualKey, annual),
    },
    saved: Boolean(monthly),
    inheritedFrom: inherited ? inherited.key.slice(prefix.length) : null,
    cashUpdatedAt: monthly?.value.cashUpdatedAt ?? null,
  };
}

export async function saveSpendingPlan(
  month: string,
  currency: string,
  input: unknown,
  revisions: SpendingPlanRevisions,
) {
  dateWindow(month);
  const plan = spendingPlanSchema.parse(input);
  if (plan.nextPayday && plan.nextPayday < `${month}-01`)
    throw new AppError("Payday must be in or after the selected month.");
  const ids = [
    ...plan.budgets.map((row) => row.categoryId),
    ...plan.bills.flatMap((row) => (row.categoryId ? [row.categoryId] : [])),
  ];
  if (ids.length) {
    const rows = await query(
      "SELECT id FROM categories WHERE id=ANY($1::text[])",
      [ids],
    );
    if (ids.some((id) => !rows.some((row) => row.id === id)))
      throw new AppError("Choose existing spending categories.");
  }
  return transaction(async (db) => {
    // A write can change the source of any later inherited month, even across years.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `spending-plan:${currency}`,
    ]);
    const current = await loadSpendingPlan(month, currency, db);
    const monthlyChanged = revisions.monthly !== current.revisions.monthly;
    const annualChanged = revisions.annual !== current.revisions.annual;
    if (monthlyChanged || annualChanged) {
      const field =
        monthlyChanged && annualChanged
          ? "The monthly plan and annual targets have"
          : monthlyChanged
            ? "The monthly plan has"
            : "The annual targets have";
      throw new AppError(
        `${field} changed since loading. Reload the latest plan before saving again.`,
        409,
      );
    }

    const cashUpdatedAt =
      plan.cashBalance === null
        ? null
        : current.plan.cashBalance === plan.cashBalance && current.cashUpdatedAt
          ? current.cashUpdatedAt
          : new Date().toISOString();
    const { investmentAnnual, pensionAnnual, ...monthly } = plan;
    await db.query(
      `INSERT INTO settings(key,value) VALUES($1,$2)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()
       WHERE settings.value - 'revision' IS DISTINCT FROM excluded.value - 'revision'`,
      [
        `spending-plan:${currency}:${month}`,
        JSON.stringify({
          plan: monthly,
          cashUpdatedAt,
          revision: randomUUID(),
        }),
      ],
    );
    const annualKey = `annual-goals:${currency}:${month.slice(0, 4)}`;
    const annualTargets =
      current.revisions.annual === planRevision(annualKey)
        ? emptyPlan()
        : current.plan;
    if (
      investmentAnnual !== annualTargets.investmentAnnual ||
      pensionAnnual !== annualTargets.pensionAnnual
    ) {
      await db.query(
        "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
        [
          annualKey,
          JSON.stringify({
            investmentAnnual,
            pensionAnnual,
            revision: randomUUID(),
          }),
        ],
      );
    }
    return loadSpendingPlan(month, currency, db);
  });
}

export async function financialOverview(
  month: string,
  currency: string,
  now = new Date(),
): Promise<FinancialOverview> {
  const today = dateInTimeZone(config.timeZone, now);
  const { from, to } = dateWindow(month);
  const timing = monthTiming(month, today);
  const priorFrom = new Date(`${from}T12:00:00Z`);
  priorFrom.setUTCMonth(priorFrom.getUTCMonth() - 3);
  const [
    saved,
    totalsRows,
    contributions,
    trend,
    uncategorizedRows,
    cashRows,
    annual,
    pendingRows,
    comparisonRows,
    categoryRows,
    bankAccounts,
    matchableTransactions,
  ] = await Promise.all([
    loadSpendingPlan(month, currency),
    query<{ gross_spending: number; refunds: number; income: number }>(
      `SELECT
        coalesce(sum(-amount) FILTER(WHERE kind='expense'),0)::bigint AS gross_spending,
        coalesce(sum(amount) FILTER(WHERE kind='refund'),0)::bigint AS refunds,
        coalesce(sum(amount) FILTER(WHERE kind='income'),0)::bigint AS income
       FROM ledger_transactions WHERE status='BOOK' AND currency=$1 AND booked_at >= $2 AND booked_at < $3`,
      [currency, from, to],
    ),
    contributionTotals(currency, from, to),
    monthlyTrend(month, currency, 6),
    query<{ amount: number; count: number }>(
      `SELECT coalesce(sum(a.amount),0)::bigint AS amount,count(distinct t.id)::int AS count
       FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id
       WHERE a.category_id='uncategorized' AND t.status='BOOK' AND t.currency=$1
         AND t.booked_at >= $2 AND t.booked_at < $3`,
      [currency, from, to],
    ),
    query<{ amount: number }>(
      `SELECT coalesce(sum(p.amount),0)::bigint AS amount FROM journal_postings p
       JOIN ledger_accounts a ON a.id=p.account_id JOIN journal_entries j ON j.id=p.entry_id
       WHERE a.code='cash:'||$1 AND ${journalVisible}`,
      [currency],
    ),
    query<{ investment: number; pension: number }>(
      `SELECT coalesce(sum(-amount) FILTER(WHERE kind='investment'),0)::bigint AS investment,coalesce(sum(-amount) FILTER(WHERE kind='pension'),0)::bigint AS pension FROM ledger_transactions WHERE status='BOOK' AND currency=$1 AND booked_at >= $2 AND booked_at < $3`,
      [currency, `${month.slice(0, 4)}-01-01`, to],
    ),
    query<{
      spending: number;
      investment: number;
      pension: number;
      outgoing: number;
      count: number;
    }>(
      `SELECT coalesce(sum(-amount) FILTER(WHERE kind='expense' AND amount<0),0)::bigint AS spending,coalesce(sum(-amount) FILTER(WHERE kind='investment' AND amount<0),0)::bigint AS investment,coalesce(sum(-amount) FILTER(WHERE kind='pension' AND amount<0),0)::bigint AS pension,coalesce(sum(-amount) FILTER(WHERE amount<0 AND kind NOT IN ('transfer','cash_movement')),0)::bigint AS outgoing,count(*)::int AS count FROM transactions t WHERE status='PDNG' AND currency=$1 AND ${transactionVisible} AND ${pendingTransactionDate} >= $2::date - 30`,
      [currency, today, config.timeZone],
    ),
    query<{ spending: number }>(
      `SELECT coalesce(sum(-amount) FILTER(WHERE kind IN ('expense','refund')),0)::bigint AS spending FROM ledger_transactions WHERE status='BOOK' AND currency=$1 AND booked_at >= $2 AND booked_at < $3 AND extract(day FROM booked_at)<=$4 GROUP BY date_trunc('month',booked_at)`,
      [
        currency,
        priorFrom.toISOString().slice(0, 10),
        from,
        timing.status === "current" ? timing.elapsed : 31,
      ],
    ),
    query<PlanCategory>(
      "SELECT id,name,color,0::bigint AS amount FROM categories ORDER BY name",
    ),
    query<AccountBalanceSnapshot>(
      `SELECT a.source,a.ignored,a.currency,a.balance,a.balance_refreshed_at,a.balance_error,
        a.provider_uid IS NOT NULL AS linked,
        coalesce(b.status='active' AND b.valid_until>now(),false) AS consent_active,
        (SELECT coalesce(sum(-t.amount),0)::bigint FROM transactions t
         WHERE t.account_id=a.id AND t.status='PDNG' AND t.currency=$1 AND t.amount<0
           AND t.kind NOT IN ('transfer','cash_movement')
           AND ${pendingTransactionDate} >= $2::date - 30) AS pending_outgoing
       FROM accounts a LEFT JOIN bank_connections b ON b.id=a.connection_id
       WHERE a.source='bank' AND NOT a.ignored`,
      [currency, today, config.timeZone],
    ),
    monthBillMatchTransactions(month, currency, today),
  ]);
  const totals = totalsRows[0];
  const bankCash =
    saved.plan.cashBalance === null
      ? syncedCashBalance(bankAccounts, currency, now.getTime())
      : null;
  const derivedCash = bankCash?.amount ?? null;
  const matchOptions = {
    currency,
    month,
    allowPending: timing.status === "current",
  };
  const billMatches = matchBillsToTransactions(
    saved.plan.bills,
    matchableTransactions,
    matchOptions,
  );
  const billPayments = eligibleBillPayments(
    matchableTransactions,
    matchOptions,
  ).map(({ id, merchant, merchantGroup, amount, date, status }) => ({
    id,
    merchant: merchantGroup || merchant,
    amount: Math.abs(amount),
    date,
    status,
  }));
  const paidPaymentIds = billMatches.flatMap((match) =>
    match.effectiveStatus === "paid" && match.transactionId
      ? [match.transactionId]
      : [],
  );
  const allocatedCategories = await query<{
    id: string;
    amount: number;
    one_off_amount: number;
    excluded_pace_amount: number;
  }>(
    `SELECT a.category_id AS id, sum(a.amount)::bigint AS amount,
        coalesce(sum(a.amount) FILTER (WHERE original.forecast_excluded),0)::bigint AS one_off_amount,
        coalesce(sum(a.amount) FILTER (
          WHERE original.forecast_excluded OR t.id=ANY($4::uuid[])
        ),0)::bigint AS excluded_pace_amount
       FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id
       JOIN transactions original ON original.id=t.id
       WHERE t.status='BOOK' AND t.kind IN ('expense','refund') AND t.currency=$1
         AND t.booked_at >= $2 AND t.booked_at < $3
       GROUP BY a.category_id`,
    [currency, from, to, paidPaymentIds],
  );
  const allocationsByCategory = new Map(
    allocatedCategories.map((row) => [row.id, row]),
  );
  const categories = categoryRows.map((row) => {
    const allocation = allocationsByCategory.get(row.id);
    return {
      ...row,
      amount: allocation?.amount ?? 0,
      oneOffAmount: allocation?.one_off_amount ?? 0,
      excludedPaceAmount: allocation?.excluded_pace_amount ?? 0,
    };
  });
  const billMatchById = new Map(billMatches.map((item) => [item.billId, item]));
  const effectiveBills = saved.plan.bills.map((bill) => {
    const match = billMatchById.get(bill.id);
    return match ? { ...bill, status: match.effectiveStatus } : bill;
  });
  const effectivePlan: SpendingPlan = {
    ...saved.plan,
    cashBalance: derivedCash !== null ? derivedCash : saved.plan.cashBalance,
    bills: effectiveBills,
  };
  const input = {
    month,
    today,
    plan: saved.plan,
    spending: totals.gross_spending - totals.refunds,
    income: totals.income,
    investment: contributions.investment,
    pension: contributions.pension,
    yearInvestment: annual[0].investment,
    yearPension: annual[0].pension,
    pending: pendingRows[0],
    categories,
  };
  return {
    ...input,
    ...saved,
    billMatches,
    bankCash,
    billPayments,
    cashBalanceSource:
      saved.plan.cashBalance !== null
        ? "manual"
        : derivedCash !== null
          ? "bank"
          : null,
    trend,
    comparison: comparisonRows.length
      ? {
          spending: Math.round(
            comparisonRows.reduce((sum, row) => sum + row.spending, 0) /
              comparisonRows.length,
          ),
          months: comparisonRows.length,
        }
      : null,
    uncategorized: {
      count: uncategorizedRows[0].count,
      amount: uncategorizedRows[0].amount,
    },
    unallocatedCash: cashRows[0].amount,
    outlook: spendingOutlook({
      ...input,
      plan: effectivePlan,
      cashPendingOutgoing: bankCash?.pendingOutgoing,
    }),
  };
}
