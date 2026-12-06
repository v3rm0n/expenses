import { normalize } from "../lib/classification";
import {
  detectRecurringCharges,
  type MatchableTransaction,
  type RecurringHistoryTransaction,
  type RecurringOverview,
} from "../lib/recurring";
import { transactionVisible } from "./account-visibility";
import { config } from "./config";
import { query, transaction } from "./db";
import { AppError } from "./errors";
import { dateWindow } from "./reporting";

const DISMISSED_KEY = "recurring:dismissed";

export async function loadDismissedRecurring(): Promise<string[]> {
  const [row] = await query<{ value: { keys?: unknown } }>(
    "SELECT value FROM settings WHERE key=$1",
    [DISMISSED_KEY],
  );
  if (!Array.isArray(row?.value?.keys)) return [];
  return row.value.keys
    .filter((item): item is string => typeof item === "string")
    .map((item) => normalize(item))
    .filter(Boolean);
}

export async function setRecurringDismissed(
  key: string,
  dismissed: boolean,
): Promise<{ keys: string[] }> {
  const normalizedKey = normalize(key);
  if (!normalizedKey) {
    throw new AppError("Choose a recurring merchant to update.");
  }
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      DISMISSED_KEY,
    ]);
    const [row] = await query<{ value: { keys?: unknown } }>(
      "SELECT value FROM settings WHERE key=$1",
      [DISMISSED_KEY],
      db,
    );
    const existing = Array.isArray(row?.value?.keys)
      ? row.value.keys
          .filter((item): item is string => typeof item === "string")
          .map((item) => normalize(item))
          .filter(Boolean)
      : [];
    const set = new Set(existing);
    if (dismissed) set.add(normalizedKey);
    else set.delete(normalizedKey);
    const keys = [...set].sort();
    await db.query(
      "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
      [DISMISSED_KEY, JSON.stringify({ keys })],
    );
    return { keys };
  });
}

export async function recurringCharges(
  currency: string,
  month?: string,
): Promise<RecurringOverview> {
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: config.timeZone,
  }).format(new Date());
  const targetMonth = month || today.slice(0, 7);
  const { to } = dateWindow(targetMonth);
  const lookbackStart = new Date(`${to}T12:00:00Z`);
  lookbackStart.setUTCMonth(lookbackStart.getUTCMonth() - 24);
  const from = lookbackStart.toISOString().slice(0, 10);

  const [rows, dismissedKeys] = await Promise.all([
    query<{
      id: string;
      merchant: string;
      description: string;
      amount: number;
      currency: string;
      booked_at: string;
      category_id: string | null;
    }>(
      `SELECT
        t.id,
        merchant_name(t.merchant) AS merchant,
        t.description,
        (-t.amount)::bigint AS amount,
        t.currency,
        t.booked_at::text AS booked_at,
        (
          SELECT a.category_id
          FROM ledger_allocations a
          WHERE a.transaction_id = t.id
          ORDER BY a.amount DESC, a.category_id ASC
          LIMIT 1
        ) AS category_id
       FROM ledger_transactions t
       WHERE t.status = 'BOOK'
         AND t.kind = 'expense'
         AND t.amount < 0
         AND t.currency = $1
         AND t.booked_at >= $2
         AND t.booked_at < $3
       ORDER BY t.booked_at ASC, t.id ASC`,
      [currency, from, to],
    ),
    loadDismissedRecurring(),
  ]);

  const history: RecurringHistoryTransaction[] = rows.map((row) => ({
    id: row.id,
    merchant: row.merchant,
    description: row.description,
    amount: row.amount,
    currency: row.currency,
    bookedAt: row.booked_at,
    categoryId: row.category_id,
  }));

  const monthEnd = new Date(Date.parse(`${to}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  const asOf = targetMonth === today.slice(0, 7) ? today : monthEnd;

  const detected = detectRecurringCharges(history, {
    asOf,
    dismissedKeys,
  });

  const items = detected.filter((item) => !item.dismissed);
  const dismissed = detected.filter((item) => item.dismissed);
  const totalMonthlyCost = items.reduce(
    (sum, item) => sum + item.monthlyCost,
    0,
  );

  return {
    currency,
    month: targetMonth,
    items,
    dismissed,
    totalMonthlyCost,
  };
}

export async function monthBillMatchTransactions(
  month: string,
  currency: string,
  today: string,
): Promise<MatchableTransaction[]> {
  const { from, to } = dateWindow(month);
  const isCurrentMonth = month === today.slice(0, 7);

  const [bookedRows, pendingRows] = await Promise.all([
    query<{
      id: string;
      merchant: string;
      merchant_group: string | null;
      description: string;
      amount: number;
      currency: string;
      kind: string;
      status: "BOOK";
      date: string | null;
    }>(
      `SELECT
        t.id,
        t.merchant,
        merchant_name(t.merchant) AS merchant_group,
        t.description,
        t.amount::bigint AS amount,
        t.currency,
        t.kind,
        t.status,
        t.booked_at::text AS date
       FROM ledger_transactions t
       WHERE t.status = 'BOOK'
         AND t.kind = 'expense'
         AND t.amount < 0
         AND t.currency = $1
         AND t.booked_at >= $2
         AND t.booked_at < $3
       ORDER BY t.booked_at ASC, t.id ASC`,
      [currency, from, to],
    ),
    isCurrentMonth
      ? query<{
          id: string;
          merchant: string;
          merchant_group: string | null;
          description: string;
          amount: number;
          currency: string;
          kind: string;
          status: "PDNG";
          date: string | null;
        }>(
          `SELECT
            t.id,
            t.merchant,
            merchant_name(t.merchant) AS merchant_group,
            t.description,
            t.amount::bigint AS amount,
            t.currency,
            t.kind,
            t.status,
            coalesce(t.booked_at, t.value_at, t.created_at::date)::text AS date
           FROM transactions t
           WHERE t.status = 'PDNG'
             AND t.kind = 'expense'
             AND t.amount < 0
             AND t.currency = $1
             AND ${transactionVisible}
             AND coalesce(t.booked_at, t.value_at, t.created_at::date) >= $2::date - 30
           ORDER BY coalesce(t.booked_at, t.value_at, t.created_at::date) ASC, t.id ASC`,
          [currency, today],
        )
      : Promise.resolve([]),
  ]);

  return [...bookedRows, ...pendingRows].map((row) => ({
    id: row.id,
    merchant: row.merchant,
    merchantGroup: row.merchant_group,
    description: row.description,
    amount: row.amount,
    currency: row.currency,
    kind: row.kind,
    status: row.status,
    date: row.date,
  }));
}
