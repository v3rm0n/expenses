import { query, type DB } from "./db";
import { AppError } from "./errors";

// Use the original bank-supplied IBAN across name variants. When the bank
// supplies only a debtor name, scope that name to the receiving account.
// Display aliases and fallback merchant names are not sender identities.
function senderKey(alias: string) {
  const iban = `upper(regexp_replace(${alias}.counterparty_iban,'[[:space:]]','','g'))`;
  const name = `merchant_key(${alias}.raw #>> '{debtor,name}')`;
  return `CASE WHEN ${iban} ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$' THEN 'iban:' || ${iban}
    WHEN ${name} NOT IN ('','bank transaction','bank transfer','unknown')
      THEN 'name:' || ${alias}.account_id || ':' || ${name}
  END`;
}

export const incomeNeedsReviewSql = `(t.status='BOOK' AND t.kind='income'
  AND EXISTS(SELECT 1 FROM accounts a WHERE a.id=t.account_id AND a.source<>'cash')
  AND NOT EXISTS(
    SELECT 1 FROM income_confirmations c
    JOIN transactions anchor ON anchor.id=c.transaction_id
    JOIN accounts a ON a.id=anchor.account_id
    WHERE (c.sender_key=(${senderKey("t")}) OR c.transaction_id=t.id)
      AND c.sender_key IS NOT DISTINCT FROM (${senderKey("anchor")})
      AND anchor.status='BOOK' AND anchor.kind='income' AND NOT a.ignored
  ))`;

export const incomeReviewGroupSizeSql = `CASE WHEN ${incomeNeedsReviewSql} THEN (
  SELECT count(*)::int FROM transactions peer JOIN accounts a ON a.id=peer.account_id
  WHERE peer.status='BOOK' AND peer.kind='income' AND NOT a.ignored AND a.source<>'cash'
    AND (peer.id=t.id OR (${senderKey("peer")})=(${senderKey("t")}))
) ELSE 0 END`;
export const identifiableIncomeSenderSql = `(${senderKey("t")}) IS NOT NULL`;

export async function confirmIncome(id: string, db: DB) {
  const [entry] = await query(
    `SELECT (${senderKey("t")}) AS sender_key
     FROM transactions t JOIN accounts a ON a.id=t.account_id
     WHERE t.id=$1 AND t.status='BOOK' AND t.kind='income' AND a.source<>'cash'
       AND NOT a.ignored FOR UPDATE OF t,a`,
    [id],
    db,
  );
  if (!entry)
    throw new AppError("Choose a visible, booked bank income payment.");
  await db.query(
    `INSERT INTO income_confirmations(transaction_id,sender_key) VALUES($1,$2)
     ON CONFLICT(transaction_id) DO UPDATE SET sender_key=excluded.sender_key,confirmed_at=now()`,
    [id, entry.sender_key],
  );
}
