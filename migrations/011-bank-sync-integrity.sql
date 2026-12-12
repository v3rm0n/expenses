ALTER TABLE accounts ADD COLUMN balance_refreshed_at timestamptz;
ALTER TABLE accounts ADD COLUMN balance_error text;
ALTER TABLE transactions ADD COLUMN bank_revision_conflict jsonb;

INSERT INTO schema_migrations(version) VALUES(11);
