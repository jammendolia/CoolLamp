CREATE TABLE account_passkeys (
  credential_id text PRIMARY KEY CHECK (octet_length(credential_id) BETWEEN 1 AND 1024 AND credential_id ~ '^[A-Za-z0-9_-]+$'),
  account_id opaque_id NOT NULL REFERENCES accounts,
  public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 2048),
  sign_count bigint NOT NULL CHECK (sign_count BETWEEN 0 AND 4294967295),
  registered_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX active_passkeys ON account_passkeys(account_id) WHERE revoked_at IS NULL;

CREATE TABLE passkey_challenges (
  id opaque_id PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('register','login')),
  challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{1,128}$'),
  account_id opaque_id REFERENCES accounts,
  installation_id opaque_id NOT NULL,
  installation jsonb,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
  CHECK ((purpose='register' AND account_id IS NOT NULL AND installation IS NULL)
    OR (purpose='login' AND account_id IS NULL AND installation IS NOT NULL))
);
CREATE INDEX passkey_challenge_expiry ON passkey_challenges(expires_at);
