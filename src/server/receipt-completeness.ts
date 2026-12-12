// The outer transaction is always aliased as t.
export const receiptCompletenessSql = `(
  CASE WHEN t.kind NOT IN ('expense','refund') THEN 'not_applicable'
    WHEN t.status<>'BOOK' THEN 'pending'
    WHEN t.receipt_not_required THEN 'exempt'
    ELSE (
      SELECT CASE WHEN count(*)=0 THEN 'missing'
        WHEN bool_or(r.status NOT IN ('ready','matched')) THEN 'invalid'
        WHEN sum(p.amount)<abs(t.amount) THEN 'partial'
        ELSE 'complete' END
      FROM receipt_payments p JOIN receipts r ON r.id=p.receipt_id
      WHERE p.transaction_id=t.id
    )
  END
)`;

export const receiptOutstandingSql = `${receiptCompletenessSql} IN ('missing','partial','invalid')`;
