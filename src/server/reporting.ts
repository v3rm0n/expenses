import { query, type DB, pool } from "./db";
import { dateInTimeZone } from "../lib/dates";
import { config } from "./config";
import { validDate, parseMoney } from "../lib/money";
import { AppError } from "./errors";
import {
  receiptReviewRequired,
  transactionNeedsReviewSql,
} from "./transaction-review";
import { transactionVisible, journalVisible } from "./account-visibility";
import {
  receiptCompletenessSql,
  receiptOutstandingSql,
} from "./receipt-completeness";
import {
  earnSpendSummary,
  monthlyCoverage,
  completeCoverage,
  type Contributions,
  type MonthlyCategoryBudget,
  type MonthlyTotals,
  type PreviousYearSummary,
  type SpendingAnalysis,
} from "../lib/spending-analysis";

export function dateWindow(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    throw new AppError("Choose a valid month.");
  const from = validDate(`${month}-01`),
    start = new Date(`${from}T12:00:00Z`);
  const to = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
  )
    .toISOString()
    .slice(0, 10);
  return { from, to };
}
export function periodWindow(month: string, months: number) {
  if (!Number.isInteger(months) || months < 1 || months > 24)
    throw new AppError("Choose a period from 1 to 24 months.");
  const { from: endMonth, to } = dateWindow(month);
  const start = new Date(`${endMonth}T12:00:00Z`);
  start.setUTCMonth(start.getUTCMonth() - (months - 1));
  return { from: start.toISOString().slice(0, 10), to };
}
// Booked and value dates are already calendar dates. Only the fallback is an instant.
export const pendingTransactionDate =
  "coalesce(t.booked_at,t.value_at,(t.created_at AT TIME ZONE $3::text)::date)";

export async function overview(
  month: string,
  currency: string,
  months = 1,
  now = new Date(),
) {
  const today = dateInTimeZone(config.timeZone, now);
  const { from, to } = periodWindow(month, months);
  const [totals] = await query<{
    transactions: number;
    gross_spending: number;
    refunds: number;
    income: number;
    expense_count: number;
  }>(
    `SELECT count(*)::int AS transactions,
    coalesce(sum(-amount) FILTER(WHERE kind='expense'),0)::bigint AS gross_spending,
    coalesce(sum(amount) FILTER(WHERE kind='refund'),0)::bigint AS refunds,
    coalesce(sum(amount) FILTER(WHERE kind='income'),0)::bigint AS income,
    count(*) FILTER(WHERE kind IN ('expense','refund'))::int AS expense_count
    FROM ledger_transactions t WHERE status='BOOK' AND currency=$1 AND booked_at >= $2 AND booked_at < $3`,
    [currency, from, to],
  );
  const [coverage] = await query<{
    receipt_count: number;
    receipt_required_count: number;
    receipt_partial_count: number;
    receipt_invalid_count: number;
    receipt_excluded_count: number;
    receipt_pending_count: number;
  }>(
    `SELECT count(*) FILTER(WHERE completeness='complete')::int AS receipt_count,
      count(*) FILTER(WHERE completeness IN ('complete','missing','partial','invalid'))::int AS receipt_required_count,
      count(*) FILTER(WHERE completeness='partial')::int AS receipt_partial_count,
      count(*) FILTER(WHERE completeness='invalid')::int AS receipt_invalid_count,
      count(*) FILTER(WHERE completeness='exempt')::int AS receipt_excluded_count,
      count(*) FILTER(WHERE completeness='pending')::int AS receipt_pending_count
    FROM (
      SELECT ${receiptCompletenessSql} AS completeness FROM transactions t
      WHERE t.status IN ('BOOK','PDNG') AND t.kind IN ('expense','refund')
        AND t.currency=$1 AND ${transactionVisible}
        AND coalesce(t.booked_at,t.value_at,t.created_at::date)>=$2
        AND coalesce(t.booked_at,t.value_at,t.created_at::date)<$3
    ) payments`,
    [currency, from, to],
  );
  const { investment, pension } = await contributionTotals(currency, from, to);
  const [uncategorized] = await query(
    `SELECT coalesce(sum(a.amount),0)::bigint AS amount,count(distinct t.id)::int AS count
    FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id WHERE a.category_id='uncategorized' AND t.status='BOOK' AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3`,
    [currency, from, to],
  );
  const categories = await query(
    `SELECT c.*,sum(a.amount)::bigint AS amount,count(distinct t.id)::int AS count FROM ledger_allocations a
    JOIN ledger_transactions t ON t.id=a.transaction_id JOIN categories c ON c.id=a.category_id
    WHERE t.status='BOOK' AND t.kind IN ('expense','refund') AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3 GROUP BY c.id ORDER BY amount DESC`,
    [currency, from, to],
  );
  const merchants = await query(
    `SELECT merchant_name(merchant) AS merchant,sum(-amount)::bigint AS amount,count(*)::int AS count FROM ledger_transactions
    WHERE status='BOOK' AND kind IN ('expense','refund') AND currency=$1 AND booked_at >= $2 AND booked_at < $3 GROUP BY merchant_name(merchant) ORDER BY amount DESC LIMIT 6`,
    [currency, from, to],
  );
  const trend = await monthlyTrend(month, currency, months);
  const recent = await transactionList(
    new URLSearchParams({
      from,
      to: new Date(new Date(`${to}T12:00:00Z`).getTime() - 86400000)
        .toISOString()
        .slice(0, 10),
      currency,
      limit: "6",
    }),
  );
  const [pending] = await query(
    `SELECT count(*)::int AS count,coalesce(sum(-amount) FILTER(WHERE amount<0),0)::bigint AS amount FROM transactions t WHERE status='PDNG' AND currency=$1 AND ${transactionVisible} AND ${pendingTransactionDate} >= $2::date - 30`,
    [currency, today, config.timeZone],
  );
  const [cash] = await query(
    `SELECT coalesce(sum(p.amount),0)::bigint AS amount FROM journal_postings p
    JOIN ledger_accounts a ON a.id=p.account_id JOIN journal_entries j ON j.id=p.entry_id WHERE a.code='cash:'||$1 AND ${journalVisible}`,
    [currency],
  );
  return {
    month,
    currency,
    from,
    to,
    ...totals,
    ...coverage,
    spending: totals.gross_spending - totals.refunds,
    net_cash_flow:
      totals.income -
      totals.gross_spending +
      totals.refunds -
      investment.net -
      pension.net,
    investment,
    pension,
    uncategorized,
    categories,
    merchants,
    trend,
    recent: recent.rows,
    pending,
    cash,
  };
}
export async function contributionTotals(
  currency: string,
  from: string,
  to: string,
) {
  const contributions = await query<
    Contributions & { kind: "investment" | "pension" }
  >(
    `SELECT k.kind,
      coalesce(sum(-t.amount) FILTER(WHERE t.amount<0 AND t.booked_at >= $2),0)::bigint AS contributed,
      coalesce(sum(t.amount) FILTER(WHERE t.amount>0 AND t.booked_at >= $2),0)::bigint AS withdrawn,
      coalesce(sum(-t.amount) FILTER(WHERE t.booked_at >= $2),0)::bigint AS net,
      coalesce(sum(-t.amount) FILTER(WHERE t.amount<0),0)::bigint AS history_contributed,
      coalesce(sum(t.amount) FILTER(WHERE t.amount>0),0)::bigint AS history_withdrawn,
      coalesce(sum(-t.amount),0)::bigint AS history_net
    FROM (VALUES ('investment'),('pension')) k(kind)
    LEFT JOIN ledger_transactions t ON t.kind=k.kind AND t.status='BOOK' AND t.currency=$1 AND t.booked_at < $3
    GROUP BY k.kind ORDER BY k.kind`,
    [currency, from, to],
  );
  return {
    investment: contributions.find((c) => c.kind === "investment")!,
    pension: contributions.find((c) => c.kind === "pension")!,
  };
}

export async function monthlyTrend(
  month: string,
  currency: string,
  months = 6,
) {
  const { from, to } = periodWindow(month, months);
  return query<MonthlyTotals>(
    `WITH months AS (SELECT generate_series($2::date,$3::date-interval '1 month',interval '1 month')::date AS month)
    SELECT to_char(m.month,'YYYY-MM') AS month,coalesce(sum(-t.amount) FILTER(WHERE t.kind IN ('expense','refund')),0)::bigint AS spending,
    coalesce(sum(t.amount) FILTER(WHERE t.kind='income'),0)::bigint AS income,
    coalesce(sum(-t.amount) FILTER(WHERE t.kind='investment'),0)::bigint AS investment,
    coalesce(sum(-t.amount) FILTER(WHERE t.kind='pension'),0)::bigint AS pension FROM months m LEFT JOIN ledger_transactions t ON t.booked_at>=m.month AND t.booked_at<m.month+interval '1 month'
    AND t.currency=$1 AND t.status='BOOK' GROUP BY m.month ORDER BY m.month`,
    [currency, from, to],
  );
}

export async function spendingAnalysis(
  month: string,
  currency: string,
  periodMonths = 6,
): Promise<SpendingAnalysis> {
  const { from, to } = periodWindow(month, periodMonths);
  const priorMonthDate = new Date(`${month}-01T12:00:00Z`);
  priorMonthDate.setUTCFullYear(priorMonthDate.getUTCFullYear() - 1);
  const priorMonth = priorMonthDate.toISOString().slice(0, 7);
  const priorWindow = periodWindow(priorMonth, periodMonths);
  const budgetPrefix = `spending-plan:${currency}:`;
  const today = dateInTimeZone(config.timeZone);
  const [
    months,
    categories,
    merchantRows,
    contributions,
    priorMonths,
    priorCategories,
    budgetRows,
    history,
  ] = await Promise.all([
    monthlyTrend(month, currency, periodMonths),
    query<SpendingAnalysis["categories"][number]>(
      `SELECT to_char(t.booked_at,'YYYY-MM') AS month,c.id,c.name,c.color,sum(a.amount)::bigint AS amount
      FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id JOIN categories c ON c.id=a.category_id
      WHERE t.status='BOOK' AND t.kind IN ('expense','refund') AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3
      GROUP BY month,c.id ORDER BY month,c.name`,
      [currency, from, to],
    ),
    query<
      Omit<SpendingAnalysis["merchants"][number], "category_id"> & {
        category_id: string | null;
      }
    >(
      `SELECT to_char(t.booked_at,'YYYY-MM') AS month,a.category_id,merchant_name(t.merchant) AS merchant,sum(a.amount)::bigint AS amount,count(distinct t.id)::int AS count
      FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id
      WHERE t.status='BOOK' AND t.kind IN ('expense','refund') AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3
      GROUP BY GROUPING SETS (
        (to_char(t.booked_at,'YYYY-MM'),merchant_name(t.merchant)),
        (to_char(t.booked_at,'YYYY-MM'),merchant_name(t.merchant),a.category_id)
      ) ORDER BY month,merchant,a.category_id`,
      [currency, from, to],
    ),
    contributionTotals(currency, from, to),
    monthlyTrend(priorMonth, currency, periodMonths),
    query<{ month: string; id: string; amount: number }>(
      `SELECT to_char(t.booked_at,'YYYY-MM') AS month,c.id,sum(a.amount)::bigint AS amount
      FROM ledger_allocations a JOIN ledger_transactions t ON t.id=a.transaction_id JOIN categories c ON c.id=a.category_id
      WHERE t.status='BOOK' AND t.kind IN ('expense','refund') AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3
      GROUP BY month,c.id ORDER BY month,c.id`,
      [currency, priorWindow.from, priorWindow.to],
    ),
    query<{
      key: string;
      value: {
        plan?: {
          budgets?: Array<{ categoryId?: unknown; amount?: unknown }>;
        };
      };
    }>(
      `SELECT key,value FROM settings WHERE key LIKE $1 AND key >= $2 AND key <= $3 ORDER BY key`,
      [
        `${budgetPrefix}%`,
        `${budgetPrefix}${from.slice(0, 7)}`,
        `${budgetPrefix}${month}`,
      ],
    ),
    // Use imported bounds where available and observed bounds for other accounts.
    query<{ from: string; to: string }>(
      `WITH activity AS (
        SELECT account_id,min(booked_at) AS first_day,max(booked_at) AS last_day
        FROM ledger_transactions WHERE status='BOOK' AND currency=$1
        GROUP BY account_id
      )
      SELECT coalesce(a.history_from,activity.first_day)::text AS "from",
        coalesce(a.history_to,activity.last_day)::text AS "to"
      FROM accounts a LEFT JOIN activity ON activity.account_id=a.id
      WHERE NOT a.ignored AND (a.currency=$1 OR activity.account_id IS NOT NULL)
        AND coalesce(a.history_from,activity.first_day) IS NOT NULL
        AND coalesce(a.history_to,activity.last_day) IS NOT NULL`,
      [currency],
    ),
  ]);
  const coverage = monthlyCoverage(
    months.map((point) => point.month),
    history,
    today,
  );
  const priorCoverage = monthlyCoverage(
    priorMonths.map((point) => point.month),
    history,
    today,
  );
  const priorSummary = earnSpendSummary(priorMonths);
  const priorCategoryTotals = new Map<string, number>();
  for (const row of priorCategories) {
    priorCategoryTotals.set(
      row.id,
      (priorCategoryTotals.get(row.id) ?? 0) + row.amount,
    );
  }
  const previousYear: PreviousYearSummary = {
    from: priorWindow.from,
    to: priorWindow.to,
    spending: priorSummary.spending,
    income: priorSummary.income,
    netCashFlow: priorSummary.afterContributions,
    activeMonths: priorSummary.activeMonths,
    coverage: priorCoverage,
    comparable: completeCoverage(coverage) && completeCoverage(priorCoverage),
    categories: [...priorCategoryTotals].map(([id, amount]) => ({
      id,
      amount,
    })),
    monthlyCategories: priorCategories,
  };
  const budgets: MonthlyCategoryBudget[] = [];
  for (const row of budgetRows) {
    const budgetMonth = row.key.slice(budgetPrefix.length);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(budgetMonth)) continue;
    const planBudgets = row.value?.plan?.budgets;
    if (!Array.isArray(planBudgets)) continue;
    for (const item of planBudgets) {
      if (
        item &&
        typeof item.categoryId === "string" &&
        typeof item.amount === "number" &&
        Number.isFinite(item.amount) &&
        item.amount >= 0
      ) {
        budgets.push({
          month: budgetMonth,
          category_id: item.categoryId,
          budget: Math.round(item.amount),
        });
      }
    }
  }
  return {
    month,
    currency,
    from,
    to,
    months,
    coverage,
    categories,
    merchants: merchantRows.flatMap((row) =>
      row.category_id === null
        ? []
        : [{ ...row, category_id: row.category_id }],
    ),
    merchantTotals: merchantRows.flatMap(({ category_id, ...row }) =>
      category_id === null ? [row] : [],
    ),
    ...contributions,
    previousYear,
    budgets,
  };
}

// Use the journal's shares for booked spending, including its uncategorized
// remainder. Pending payments and other kinds keep their stored classifications.
export const reportAllocations = `(
  SELECT category_id,amount,source FROM ledger_allocations
  WHERE transaction_id=t.id AND t.status='BOOK' AND t.kind IN ('expense','refund')
  UNION ALL
  SELECT category_id,amount,source FROM allocations
  WHERE transaction_id=t.id AND (t.status<>'BOOK' OR t.kind NOT IN ('expense','refund'))
)`;

export function transactionFilters(
  params: URLSearchParams,
  requireReceipts = true,
) {
  const values: unknown[] = [],
    conditions: string[] = ["t.status<>'SUPERSEDED'", transactionVisible];
  const add = (condition: string, value: unknown) => {
    values.push(value);
    conditions.push(condition.replace(/\?/g, `$${values.length}`));
  };
  if (params.get("month")) {
    const { from, to } = dateWindow(params.get("month")!);
    add("(t.booked_at>=? OR t.status='PDNG' AND t.booked_at IS NULL)", from);
    add("(t.booked_at<? OR t.status='PDNG' AND t.booked_at IS NULL)", to);
  }
  if (params.get("from")) add("t.booked_at>=?", validDate(params.get("from")!));
  if (params.get("to")) add("t.booked_at<=?", validDate(params.get("to")!));
  if (params.get("currency"))
    add("t.currency=?", params.get("currency")!.toUpperCase());
  if (params.get("account")) add("t.account_id::text=?", params.get("account"));
  if (params.get("category"))
    add(
      `EXISTS(SELECT 1 FROM ${reportAllocations} ca WHERE ca.category_id=?)`,
      params.get("category"),
    );
  if (params.get("kind") === "spending")
    conditions.push("t.kind IN ('expense','refund')");
  else if (params.get("kind")) add("t.kind=?", params.get("kind"));
  if (params.has("merchantGroup"))
    add("merchant_name(t.merchant)=?", params.get("merchantGroup"));
  if (params.get("status")) add("t.status=?", params.get("status"));
  if (params.get("search"))
    add(
      "(t.merchant ILIKE ? OR merchant_name(t.merchant) ILIKE ? OR t.description ILIKE ? OR t.note ILIKE ? OR EXISTS(SELECT 1 FROM receipt_payments rp JOIN receipt_items ri ON ri.receipt_id=rp.receipt_id WHERE rp.transaction_id=t.id AND ri.description ILIKE ?))",
      `%${params.get("search")!.slice(0, 200)}%`,
    );
  if (params.get("minimum"))
    add(
      "abs(t.amount)>=?",
      parseMoney(params.get("minimum")!, params.get("currency") || "EUR"),
    );
  if (params.get("maximum"))
    add(
      "abs(t.amount)<=?",
      parseMoney(params.get("maximum")!, params.get("currency") || "EUR"),
    );
  if (params.get("receipt") === "missing")
    conditions.push(receiptOutstandingSql);
  if (params.get("receipt") === "not_required")
    conditions.push(`${receiptCompletenessSql}='exempt'`);
  if (params.get("receipt") === "linked")
    conditions.push(
      "EXISTS(SELECT 1 FROM receipt_payments rp WHERE rp.transaction_id=t.id)",
    );
  if (params.get("review") === "true")
    conditions.push(transactionNeedsReviewSql(requireReceipts));
  return { where: conditions.join(" AND "), values };
}
export async function transactionReportFilters(
  params: URLSearchParams,
  db: DB = pool,
) {
  const requireReceipts =
    params.get("review") === "true" ? await receiptReviewRequired(db) : true;
  return transactionFilters(params, requireReceipts);
}

export async function transactionList(params: URLSearchParams, db: DB = pool) {
  const { where, values } = await transactionReportFilters(params, db);
  // Totals cover booked payments only, matching Overview. With a category
  // filter, the category's share of split payments is totalled separately.
  const category = params.get("category");
  const [count] = await query(
    `SELECT count(*)::int AS count,
      coalesce(sum(t.amount) FILTER (WHERE t.status='BOOK'),0)::bigint AS booked_total,
      ${
        category
          ? `coalesce(sum((SELECT sum(ca.amount) FROM ${reportAllocations} ca WHERE ca.category_id=$${values.length + 1})) FILTER (WHERE t.status='BOOK'),0)::bigint`
          : "NULL::bigint"
      } AS category_total
    FROM transactions t WHERE ${where}`,
    category ? [...values, category] : values,
    db,
  );
  const limit = Math.min(100, Math.max(1, Number(params.get("limit")) || 50)),
    page = Math.max(1, Number(params.get("page")) || 1);
  const rows = await query(
    `SELECT t.id,t.account_id,t.amount,t.currency,t.kind,t.status,t.booked_at,t.merchant,merchant_name(t.merchant) AS merchant_group,t.description,t.manual,t.note,t.receipt_not_required,COALESCE(NULLIF(a.nickname,''),a.name) AS account_name,a.source,
    coalesce((SELECT jsonb_agg(jsonb_build_object('category_id',al.category_id,'name',c.name,'color',c.color,'amount',al.amount,'source',al.source)) FROM ${reportAllocations} al JOIN categories c ON c.id=al.category_id),'[]') AS allocations,
    (SELECT count(*)::int FROM receipt_payments p WHERE p.transaction_id=t.id) AS receipt_count FROM transactions t JOIN accounts a ON a.id=t.account_id
    WHERE ${where} ORDER BY t.booked_at DESC,t.created_at DESC,t.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, (page - 1) * limit],
    db,
  );
  return {
    rows,
    count: count.count,
    page,
    limit,
    bookedTotal: count.booked_total,
    categoryTotal: count.category_total,
  };
}
// The product report and item CSV both filter individual item rows.
export function receiptItemFilters(
  params: URLSearchParams,
  window?: { from: string; to: string } | null,
) {
  const conditions = ["r.status<>'duplicate'"];
  const values: unknown[] = [];
  const add = (condition: string, value: string) => {
    values.push(value);
    conditions.push(condition.replace(/\?/g, `$${values.length}`));
  };
  if (params.get("currency")) add("r.currency=?", params.get("currency")!);
  if (window) {
    add("r.purchased_at>=?", window.from);
    add("r.purchased_at<?", window.to);
  }
  if (params.get("from"))
    add("r.purchased_at>=?", validDate(params.get("from")!));
  if (params.get("to")) add("r.purchased_at<=?", validDate(params.get("to")!));
  if (params.get("category")) add("ri.category_id=?", params.get("category")!);
  if (params.get("retailer")) add("r.retailer=?", params.get("retailer")!);
  const search = params.get("search")?.trim();
  if (search)
    add(
      "(ri.description ILIKE ? OR coalesce(r.merchant,'') ILIKE ?)",
      `%${search.slice(0, 200)}%`,
    );
  return { where: conditions.join(" AND "), values };
}

const receiptColumns = `SELECT r.*,coalesce((SELECT sum(p.amount)::bigint FROM receipt_payments p WHERE p.receipt_id=r.id),0) AS linked_amount,
    (SELECT count(*)::int FROM receipt_items ri WHERE ri.receipt_id=r.id) AS item_count FROM receipts r`;
const RECEIPT_STATUSES = new Set([
  "review",
  "ready",
  "matched",
  "processing",
  "error",
]);
export function receiptFilters(params: URLSearchParams) {
  const conditions = ["r.status<>'duplicate'"],
    values: unknown[] = [];
  const add = (condition: string, value: unknown) => {
    values.push(value);
    conditions.push(condition.replace(/\?/g, `$${values.length}`));
  };
  if (params.get("review") === "true")
    conditions.push(
      "(r.status IN ('review','ready') OR r.status='matched' AND coalesce((SELECT sum(p.amount) FROM receipt_payments p WHERE p.receipt_id=r.id),0)<abs(r.total))",
    );
  if (params.get("retailer")) add("r.retailer=?", params.get("retailer"));
  const status = params.get("status");
  if (status) {
    if (!RECEIPT_STATUSES.has(status))
      throw new AppError("Choose a valid receipt status.");
    add("r.status=?", status);
  }
  if (params.get("from"))
    add("r.purchased_at>=?", validDate(params.get("from")!));
  if (params.get("to")) add("r.purchased_at<=?", validDate(params.get("to")!));
  const search = params.get("search")?.trim();
  if (search)
    add(
      "(coalesce(r.merchant,'') ILIKE ? OR r.filename ILIKE ? OR coalesce(r.receipt_number,'') ILIKE ? OR r.text ILIKE ? OR EXISTS(SELECT 1 FROM receipt_items ri WHERE ri.receipt_id=r.id AND ri.description ILIKE ?))",
      `%${search.slice(0, 200)}%`,
    );
  return { where: conditions.join(" AND "), values };
}
export async function receiptList(review = false) {
  const { where, values } = receiptFilters(
    new URLSearchParams(review ? { review: "true" } : {}),
  );
  return query(
    `${receiptColumns} WHERE ${where} ORDER BY r.created_at DESC,r.id DESC`,
    values,
  );
}
export async function nextReviewReceiptId(id: string) {
  const { where } = receiptFilters(new URLSearchParams({ review: "true" }));
  // The current receipt still defines the position when it no longer needs review.
  const [next] = await query<{ id: string }>(
    `SELECT r.id FROM receipts r WHERE ${where}
     AND (r.created_at,r.id)<(SELECT created_at,id FROM receipts WHERE id=$1)
     ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,
    [id],
  );
  return next?.id ?? null;
}
export async function receiptPage(params: URLSearchParams) {
  const { where, values } = receiptFilters(params);
  const limit = 50;
  const requestedPage = Math.max(
    1,
    Math.floor(Number(params.get("page")) || 1),
  );
  const [count] = await query(
    `SELECT count(*)::int AS count FROM receipts r WHERE ${where}`,
    values,
  );
  const page = Math.min(
    requestedPage,
    Math.max(1, Math.ceil(count.count / limit)),
  );
  const rows = await query(
    `${receiptColumns} WHERE ${where} ORDER BY r.created_at DESC,r.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, (page - 1) * limit],
  );
  const search = params.get("search")?.trim();
  if (search && rows.length) {
    const matches = await query<{
      receipt_id: string;
      description: string;
      amount: number;
    }>(
      `SELECT receipt_id,description,amount
      FROM receipt_items
      WHERE receipt_id=ANY($1::uuid[]) AND description ILIKE $2
      ORDER BY position`,
      [rows.map((row) => row.id), `%${search.slice(0, 200)}%`],
    );
    const byReceipt = new Map<
      string,
      Array<{ description: string; amount: number }>
    >();
    for (const match of matches) {
      const list = byReceipt.get(match.receipt_id) || [];
      if (list.length < 4)
        list.push({ description: match.description, amount: match.amount });
      byReceipt.set(match.receipt_id, list);
    }
    for (const row of rows) row.matched_items = byReceipt.get(row.id) || [];
  }
  return { rows, count: count.count, page, limit };
}
export async function receiptDetail(
  id: string,
  preferredTransactionId: string | null = null,
) {
  const [receipt] = await query("SELECT * FROM receipts WHERE id=$1", [id]);
  if (!receipt) throw new AppError("Receipt not found.", 404);
  const items = await query(
    "SELECT ri.*,c.name AS category_name FROM receipt_items ri JOIN categories c ON c.id=ri.category_id WHERE receipt_id=$1 ORDER BY position",
    [id],
  );
  const suggestedCategories = await query(
    `SELECT c.id,c.name,c.color FROM categories c
    LEFT JOIN (
      SELECT i.category_id,count(*) AS uses FROM receipt_items i
      JOIN receipts r ON r.id=i.receipt_id WHERE r.status<>'duplicate'
      GROUP BY i.category_id
    ) usage ON usage.category_id=c.id
    WHERE c.id NOT IN ('uncategorized','investments','pension')
    ORDER BY CASE WHEN c.id='groceries' THEN 0 ELSE 1 END,
      coalesce(usage.uses,0) DESC,
      CASE c.id WHEN 'household' THEN 0 WHEN 'health' THEN 1 WHEN 'restaurants' THEN 2 ELSE 3 END,c.name
    LIMIT 4`,
  );
  const links = await query(
    `SELECT p.*,t.merchant,t.booked_at,t.currency,t.amount AS transaction_amount,t.status,t.description,COALESCE(NULLIF(a.nickname,''),a.name) AS account_name,a.source FROM receipt_payments p JOIN transactions t ON t.id=p.transaction_id JOIN accounts a ON a.id=t.account_id WHERE p.receipt_id=$1 AND NOT a.ignored`,
    [id],
  );
  const candidates =
    receipt.purchased_at && receipt.total
      ? await query(
          `SELECT t.id,t.merchant,t.description,t.status,t.booked_at,t.amount,t.currency,COALESCE(NULLIF(a.nickname,''),a.name) AS account_name,
    abs(t.amount)-coalesce((SELECT sum(p.amount)::bigint FROM receipt_payments p WHERE p.transaction_id=t.id),0) AS available_amount
    FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE NOT a.ignored AND t.status IN ('BOOK','PDNG') AND t.currency=$1 AND t.kind=$2
    AND coalesce(t.booked_at,t.value_at,(t.created_at AT TIME ZONE $7::text)::date) BETWEEN $3::date-1 AND $3::date+7 AND NOT EXISTS(SELECT 1 FROM receipt_payments p WHERE p.receipt_id=$4 AND p.transaction_id=t.id)
    AND abs(t.amount)>coalesce((SELECT sum(p.amount)::bigint FROM receipt_payments p WHERE p.transaction_id=t.id),0)
    ORDER BY CASE WHEN t.id=$6::uuid THEN 0 ELSE 1 END,abs(abs(t.amount)-abs($5::bigint)),CASE WHEN t.status='BOOK' THEN 0 ELSE 1 END,t.booked_at,t.id LIMIT 30`,
          [
            receipt.currency,
            receipt.total > 0 ? "expense" : "refund",
            receipt.purchased_at,
            id,
            receipt.total,
            preferredTransactionId,
            config.timeZone,
          ],
        )
      : [];
  return {
    ...receipt,
    items,
    links,
    suggested_categories: suggestedCategories,
    candidates: candidates.filter((c) => c.available_amount > 0),
  };
}
export async function applicationState() {
  const [owner] = await query("SELECT name FROM owner");
  const categories = await query(
    "SELECT * FROM categories ORDER BY CASE WHEN id='uncategorized' THEN 1 ELSE 0 END,name",
  );
  const accounts = await query(
    "SELECT a.*,a.provider_uid IS NOT NULL AS linked,b.bank_name,b.country,b.status AS connection_status FROM accounts a LEFT JOIN bank_connections b ON b.id=a.connection_id ORDER BY a.source,a.name,a.currency",
  );
  const currencies = await query(
    "SELECT DISTINCT currency FROM (SELECT currency FROM transactions UNION SELECT currency FROM accounts UNION SELECT currency FROM ledger_accounts UNION SELECT currency FROM receipts UNION SELECT 'EUR') x WHERE currency IS NOT NULL ORDER BY currency",
  );
  const reviewSql = transactionNeedsReviewSql(await receiptReviewRequired());
  const [review] = await query(`SELECT
    (SELECT count(*)::int FROM transactions t WHERE ${reviewSql}) AS transactions,
    (SELECT count(*)::int FROM receipts r WHERE status IN ('review','ready') OR status='matched' AND coalesce((SELECT sum(p.amount) FROM receipt_payments p WHERE p.receipt_id=r.id),0)<abs(r.total)) AS receipts,
    (SELECT count(*)::int FROM inbound_emails WHERE status IN ('review','error') AND resolved_at IS NULL) AS emails`);
  const alerts = await getActiveAlerts();
  return {
    owner: owner.name,
    categories,
    accounts,
    currencies: currencies.map((c) => c.currency),
    review,
    alerts,
    appUrl: configUrl(),
    timeZone: config.timeZone,
  };
}
import { getActiveAlerts } from "./alerts";
function configUrl() {
  return config.appUrl;
}
