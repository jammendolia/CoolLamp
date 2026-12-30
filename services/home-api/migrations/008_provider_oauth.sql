CREATE TABLE provider_oauth_attempts (
  id opaque_id PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('google','apple','facebook')),
  mode text NOT NULL CHECK (mode IN ('login','link')),
  completion_challenge bytea NOT NULL CHECK (octet_length(completion_challenge) = 32),
  account_id opaque_id REFERENCES accounts ON DELETE CASCADE,
  installation_id opaque_id,
  session_id opaque_id,
  opened_at timestamptz,
  state_hash bytea UNIQUE CHECK (octet_length(state_hash) = 32),
  nonce_hash bytea CHECK (octet_length(nonce_hash) = 32),
  callback_at timestamptz,
  identity jsonb,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  FOREIGN KEY (installation_id, account_id) REFERENCES installations(id,account_id) ON DELETE CASCADE,
  CHECK ((mode = 'login' AND account_id IS NULL AND installation_id IS NULL AND session_id IS NULL) OR
         (mode = 'link' AND account_id IS NOT NULL AND installation_id IS NOT NULL AND session_id IS NOT NULL)),
  CHECK (state_hash IS NULL OR (opened_at IS NOT NULL AND callback_at IS NULL)),
  CHECK (nonce_hash IS NULL OR (opened_at IS NOT NULL AND provider <> 'facebook')),
  CHECK (callback_at IS NULL OR (opened_at IS NOT NULL AND state_hash IS NULL)),
  CHECK (identity IS NULL OR (callback_at IS NOT NULL AND state_hash IS NULL AND nonce_hash IS NULL))
);
CREATE INDEX provider_oauth_expiry ON provider_oauth_attempts(expires_at);
