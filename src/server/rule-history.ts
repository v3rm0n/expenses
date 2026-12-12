import { matchingRule, normalize } from "../lib/classification";
import { matchesSimilarTransaction } from "../lib/similar-transactions";
import type { Rule } from "../lib/types";
import { query, transaction, type DB } from "./db";
import { acquireImportLock } from "./import-window";
import { lockReceiptAllocations, reclassifyLocked } from "./ledger";
import type { SimilarCategoryRule } from "./similar-transactions";

export type RuleScope = Pick<Rule, "field" | "pattern">;

// Imports hold the shared lock from before writes until commit. Holding it
// exclusively makes rule mutations and their historical candidates consistent.
export function ruleTransaction<T>(
  apply: Parameters<typeof transaction<T>>[0],
) {
  return transaction(async (db) => {
    await acquireImportLock(db, true);
    await lockReceiptAllocations(db);
    return apply(db);
  });
}

// Filter ASCII values in SQL and let the existing matcher handle Unicode
// normalization and locale-specific casing. Both passes use literal substrings.
function possiblyMatches(column: string) {
  return `(octet_length(convert_to(${column}, 'UTF8'))<>char_length(${column})
    OR strpos(translate(regexp_replace(${column} COLLATE "C", '[[:space:]]+', ' ', 'g'),
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), $1)>0)`;
}

export async function applyRulesToHistory(
  db?: DB,
  scope?: RuleScope,
): Promise<number> {
  if (!db) return ruleTransaction((tx) => applyRulesToHistory(tx, scope));
  if (scope && scope.field !== "product") {
    const field = scope.field === "merchant" ? "merchant" : "description";
    const pattern = normalize(scope.pattern);
    const candidates = await query<{ id: string; value: string }>(
      `SELECT id,${field} AS value FROM transactions
      WHERE NOT manual AND ${possiblyMatches(field)}`,
      [pattern],
      db,
    );
    return reclassifyLocked(
      db,
      candidates
        .filter(({ value }) => normalize(value).includes(pattern))
        .map(({ id }) => id),
    );
  }

  let receiptIds: string[] | undefined;
  const pattern = scope && normalize(scope.pattern);
  if (pattern !== undefined) {
    const candidates = await query<{ receipt_id: string; description: string }>(
      `SELECT receipt_id,description FROM receipt_items
      WHERE NOT manual AND ${possiblyMatches("description")}`,
      [pattern],
      db,
    );
    receiptIds = [
      ...new Set(
        candidates
          .filter(({ description }) => normalize(description).includes(pattern))
          .map(({ receipt_id }) => receipt_id),
      ),
    ];
    if (!receiptIds.length) return 0;
  }
  const changedReceipts = await applyProductRules(db, receiptIds, pattern);
  if (!scope) return reclassifyLocked(db);
  if (!changedReceipts.length) return 0;
  const links = await query<{ transaction_id: string }>(
    "SELECT DISTINCT transaction_id FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
    [changedReceipts],
    db,
  );
  return reclassifyLocked(
    db,
    links.map(({ transaction_id }) => transaction_id),
  );
}

async function applyProductRules(
  db: DB,
  receiptIds?: string[],
  pattern?: string,
) {
  // Serialize with owner edits to the receipt. Load entire selected receipts
  // because Wolt discounts can inherit the preceding item's category.
  const receipts = await query<{ id: string }>(
    `SELECT r.id FROM receipts r
      WHERE ${receiptIds ? "r.id=ANY($1::uuid[])" : "EXISTS(SELECT 1 FROM receipt_items i WHERE i.receipt_id=r.id AND NOT i.manual)"}
      ORDER BY r.id FOR UPDATE`,
    receiptIds ? [receiptIds] : [],
    db,
  );
  if (!receipts.length) return [];

  const rules = await query<Rule>(
    "SELECT * FROM rules WHERE enabled AND field='product' ORDER BY priority",
    [],
    db,
  );
  const items = await query(
    `SELECT i.id,i.receipt_id,i.description,i.amount,i.category_id,i.manual,i.parsed_category_id,r.merchant,r.retailer
    FROM receipt_items i JOIN receipts r ON r.id=i.receipt_id
    WHERE i.receipt_id=ANY($1::uuid[]) ORDER BY i.receipt_id,i.position`,
    [receipts.map(({ id }) => id)],
    db,
  );

  const changedReceipts = new Set<string>();
  let receiptId: string | undefined;
  let previousCategory: string | undefined;
  let previousChanged = false;
  for (const item of items) {
    if (item.receipt_id !== receiptId) {
      receiptId = item.receipt_id;
      previousCategory = undefined;
      previousChanged = false;
    }
    const woltDiscount =
      item.retailer === "wolt" &&
      /^Discount$/i.test(item.description) &&
      item.amount < 0;
    let category = item.category_id;
    if (
      !item.manual &&
      (pattern === undefined ||
        normalize(item.description).includes(pattern) ||
        (woltDiscount && previousChanged))
    ) {
      const rule = matchingRule(
        rules,
        item.merchant || "",
        "",
        item.description,
      );
      // Older rows without parser categories keep their current category.
      category =
        rule?.category_id || item.parsed_category_id || item.category_id;
      if (!rule && woltDiscount && previousCategory)
        category = previousCategory;
      if (category !== item.category_id) {
        await db.query("UPDATE receipt_items SET category_id=$2 WHERE id=$1", [
          item.id,
          category,
        ]);
        changedReceipts.add(item.receipt_id);
      }
    }
    if (item.amount > 0) {
      previousCategory = category;
      previousChanged = category !== item.category_id;
    }
  }
  return [...changedReceipts];
}

export async function applySimilarRuleDeletion(
  rule: SimilarCategoryRule,
  db: DB,
) {
  const candidates = await query<{
    id: string;
    merchant: string;
    description: string;
  }>(
    `SELECT t.id,t.merchant,t.description FROM transactions t
    WHERE NOT t.manual AND t.kind=$2 AND t.currency=$3
      AND ${possiblyMatches("t.merchant")}
      AND NOT EXISTS(SELECT 1 FROM receipt_payments p WHERE p.transaction_id=t.id)`,
    [rule.merchant, rule.kind, rule.currency],
    db,
  );
  return reclassifyLocked(
    db,
    candidates
      .filter((entry) =>
        matchesSimilarTransaction(entry, rule.merchant, rule.pattern),
      )
      .map(({ id }) => id),
  );
}
