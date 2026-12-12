ALTER TABLE inbound_emails ADD COLUMN resolved_at timestamptz;
ALTER TABLE inbound_emails ADD COLUMN retry_requested boolean NOT NULL DEFAULT false;
CREATE INDEX inbound_email_review_order ON inbound_emails
  ((resolved_at IS NULL), received_at DESC, id DESC)
  WHERE status IN ('review','error');
INSERT INTO schema_migrations(version) VALUES(13);
