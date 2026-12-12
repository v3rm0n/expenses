CREATE TABLE income_confirmations (
  transaction_id uuid PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  sender_key text,
  confirmed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX income_confirmations_sender ON income_confirmations(sender_key);

CREATE INDEX receipt_payments_transaction ON receipt_payments(transaction_id);

INSERT INTO schema_migrations(version) VALUES(12);
