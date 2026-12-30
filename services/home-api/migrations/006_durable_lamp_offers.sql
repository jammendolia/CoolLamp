-- A null deadline identifies a durable offer. Timed deliveries keep their original deadline and behavior.
ALTER TABLE lamp_deliveries
  ALTER COLUMN expires_at DROP NOT NULL,
  ADD COLUMN accepted_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD CHECK (accepted_at IS NULL OR cancelled_at IS NULL),
  ADD CHECK (expires_at IS NULL OR (accepted_at IS NULL AND cancelled_at IS NULL)),
  ADD CHECK (expires_at IS NOT NULL OR confirmed_at IS NULL OR accepted_at IS NOT NULL),
  ADD CHECK (cancelled_at IS NULL OR envelope IS NULL);
