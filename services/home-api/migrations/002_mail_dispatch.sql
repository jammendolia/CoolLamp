ALTER TABLE outbox
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN discarded_at timestamptz,
  ADD CONSTRAINT one_mail_outcome CHECK (
    discarded_at IS NULL OR (topic='auth-mail' AND delivered_at IS NULL)
  );

CREATE INDEX mail_dispatch ON outbox(available_at,id)
  WHERE topic='auth-mail' AND delivered_at IS NULL AND discarded_at IS NULL;
