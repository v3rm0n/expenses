CREATE INDEX rule_history_manual ON transactions(kind,currency)
  WHERE manual AND status='BOOK';
CREATE INDEX receipt_payments_transaction ON receipt_payments(transaction_id);
CREATE INDEX rule_history_receipt_choices ON corrections(entity_id)
  WHERE entity='transaction' AND jsonb_typeof(change->'receiptNotRequired')='boolean'
    AND NOT (change ? 'inheritedFromMerchant');
INSERT INTO schema_migrations(version) VALUES(15);
