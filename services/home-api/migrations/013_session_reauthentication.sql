-- Existing sessions keep their original freshness and expiry until reauthenticated.
ALTER TABLE sessions ADD COLUMN reauthenticated_at timestamptz;

CREATE TABLE passkey_reauth_challenges (
  id opaque_id PRIMARY KEY,
  session_id opaque_id NOT NULL UNIQUE REFERENCES sessions(public_id) ON DELETE CASCADE,
  challenge text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{1,128}$'),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes'
);
CREATE INDEX passkey_reauth_challenge_expiry ON passkey_reauth_challenges(expires_at);
