import { config } from "./config";
import { query, pool, type DB } from "./db";
import { validDate } from "../lib/money";
import { AppError } from "./errors";
import { transactionVisible } from "./account-visibility";

// Keep historical conflicts visible even when receipt coverage review is off.
export const paymentDirectionConflict = `(
  (t.kind='expense' AND t.amount>0)
  OR (t.kind IN ('income','refund') AND t.amount<0)
  OR EXISTS(
    SELECT 1 FROM receipt_payments p JOIN receipts r ON r.id=p.receipt_id
    WHERE p.transaction_id=t.id AND r.total<>0 AND (
      r.currency<>t.currency OR sign(r.total)=sign(t.amount)
      OR t.kind<>CASE WHEN r.total>0 THEN 'expense' ELSE 'refund' END
    )
  )
)`;

export function transactionNeedsReviewSql(requireReceipts = true) {
  const receiptClause = requireReceipts
    ? `OR (NOT t.receipt_not_required AND (
      coalesce((SELECT sum(p.amount) FROM receipt_payments p WHERE p.transaction_id=t.id),0) < abs(t.amount)
      OR EXISTS(SELECT 1 FROM receipt_payments p JOIN receipts r ON r.id=p.receipt_id WHERE p.transaction_id=t.id AND r.status NOT IN ('ready','matched'))
    ))`
    : "";
  return `${transactionVisible} AND (t.bank_revision_conflict IS NOT NULL OR (t.status='BOOK' AND (
  ${paymentDirectionConflict}
  OR (t.kind IN ('expense','refund') AND (
    NOT EXISTS(SELECT 1 FROM allocations a WHERE a.transaction_id=t.id)
    OR EXISTS(SELECT 1 FROM allocations a WHERE a.transaction_id=t.id AND a.category_id='uncategorized' AND a.amount<>0)
    ${receiptClause}
  ))
  OR (t.kind='income' AND NOT t.manual AND NOT EXISTS(
    SELECT 1 FROM transactions prior
    WHERE prior.id<>t.id AND prior.status='BOOK' AND prior.kind='income'
      AND merchant_name(prior.merchant)=merchant_name(t.merchant)
  ))
)))`;
}

export const transactionNeedsReview = transactionNeedsReviewSql(true);

export async function receiptReviewRequired(db: DB = pool): Promise<boolean> {
  const [row] = await query<{ value: unknown }>(
    "SELECT value FROM settings WHERE key='receipt_review_required'",
    [],
    db,
  );
  return typeof row?.value === "boolean" ? row.value : true;
}

export async function saveReceiptReviewRequired(
  required: boolean,
  db: DB = pool,
) {
  await db.query(
    "INSERT INTO settings(key,value) VALUES('receipt_review_required',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
    [JSON.stringify(required)],
  );
  return { receiptReviewRequired: required };
}

export async function transactionReviewQueue(
  params: URLSearchParams,
  db: DB = pool,
) {
  let from: string, to: string;
  try {
    from = validDate(params.get("from") || "");
    to = validDate(params.get("to") || "");
  } catch {
    throw new AppError("Choose valid start and end dates.");
  }
  if (from > to)
    throw new AppError("The start date must be before the end date.");
  const currency = params.get("currency") || "";
  if (currency && !/^[A-Z]{3}$/.test(currency))
    throw new AppError("Choose a valid currency.");
  const reviewSql = transactionNeedsReviewSql(await receiptReviewRequired(db));
  // Only IDs are loaded up front; transaction details load one at a time.
  // The queue covers the whole period rather than stopping at a table page.
  const rows = await query<{ id: string }>(
    `SELECT t.id FROM transactions t WHERE ${reviewSql}
    AND coalesce(t.booked_at,t.value_at,(t.created_at AT TIME ZONE $3)::date) BETWEEN $1 AND $2 ${currency ? "AND t.currency=$4" : ""}
    ORDER BY t.booked_at,t.created_at,t.id`,
    [from, to, config.timeZone, ...(currency ? [currency] : [])],
    db,
  );
  return { ids: rows.map((row) => row.id) };
}
