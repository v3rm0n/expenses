import { normalize } from "../lib/classification";
import { query, type DB } from "./db";
import { transactionVisible } from "./account-visibility";

type MerchantEntry = {
  id: string;
  merchant: string;
  kind: string;
  currency: string;
};

type MerchantChoices<T> = Map<string, Set<T>>;
type HistoryPartitions<T> = Map<string, MerchantChoices<T>>;

// A batch only caches the kind/currency partitions it actually reads.
export class MerchantHistory {
  readonly categories: HistoryPartitions<string | null> = new Map();
  readonly receiptRequirements: HistoryPartitions<boolean> = new Map();
}

async function merchantChoices<T>(
  entry: MerchantEntry,
  db: DB,
  sql: string,
  partitions?: HistoryPartitions<T>,
) {
  const merchant = normalize(entry.merchant);
  if (
    !merchant ||
    merchant === "bank transaction" ||
    !["expense", "refund"].includes(entry.kind)
  )
    return;

  const key = `${entry.kind}:${entry.currency}`;
  let choices = partitions?.get(key);
  if (!choices) {
    const rows = await query<{ merchant: string; value: T }>(
      sql,
      [entry.kind, entry.currency, partitions ? null : entry.id],
      db,
    );
    choices = new Map();
    for (const row of rows) {
      const normalized = normalize(row.merchant);
      let values = choices.get(normalized);
      if (!values) choices.set(normalized, (values = new Set()));
      values.add(row.value);
    }
    partitions?.set(key, choices);
  }
  return choices.get(merchant);
}

// A split or conflicting correction makes a merchant unsuitable for inference.
export async function historicalMerchantCategory(
  entry: MerchantEntry,
  db: DB,
  history?: MerchantHistory,
) {
  const categories = await merchantChoices(
    entry,
    db,
    `SELECT t.merchant,
      CASE WHEN count(a.category_id)=1 AND bool_and(a.source='manual')
        AND sum(a.amount)=-t.amount THEN min(a.category_id) END AS value
    FROM transactions t LEFT JOIN allocations a ON a.transaction_id=t.id
    WHERE t.kind=$1 AND t.currency=$2 AND ($3::uuid IS NULL OR t.id<>$3)
      AND t.manual AND t.status='BOOK' AND ${transactionVisible}
      AND NOT EXISTS(SELECT 1 FROM receipt_payments p WHERE p.transaction_id=t.id)
    GROUP BY t.id`,
    history?.categories,
  );
  if (categories?.size !== 1) return;
  const [category] = categories;
  if (
    category &&
    !["uncategorized", "investments", "pension"].includes(category)
  )
    return category;
}

export const explicitReceiptRequirement = `c.entity='transaction' AND jsonb_typeof(c.change->'receiptNotRequired')='boolean'
    AND NOT (c.change ? 'inheritedFromMerchant')`;

// Only new imports inherit exemptions. An existing payment's flag, including
// an explicit "receipt required" correction, is never overwritten on reimport.
export async function inheritReceiptRequirement(
  entry: MerchantEntry,
  db: DB,
  history?: MerchantHistory,
) {
  const choices = await merchantChoices(
    entry,
    db,
    `SELECT DISTINCT t.merchant,t.receipt_not_required AS value
    FROM transactions t
    WHERE t.kind=$1 AND t.currency=$2 AND ($3::uuid IS NULL OR t.id<>$3)
      AND t.status='BOOK' AND ${transactionVisible}
      AND EXISTS(SELECT 1 FROM corrections c WHERE c.entity_id=t.id::text
        AND ${explicitReceiptRequirement})`,
    history?.receiptRequirements,
  );
  if (choices?.size !== 1 || !choices.has(true)) return;
  await db.query(
    "UPDATE transactions SET receipt_not_required=true WHERE id=$1",
    [entry.id],
  );
  await db.query(
    "INSERT INTO corrections(entity,entity_id,change) VALUES('transaction',$1,$2)",
    [
      entry.id,
      JSON.stringify({
        receiptNotRequired: true,
        inheritedFromMerchant: normalize(entry.merchant),
      }),
    ],
  );
}
