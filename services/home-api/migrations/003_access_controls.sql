-- Deploy with the matching native build. Legacy sessions carry no phone proof.
UPDATE sessions SET revoked_at=now() WHERE revoked_at IS NULL;
ALTER TABLE sessions
  ADD COLUMN public_id opaque_id UNIQUE,
  ADD COLUMN issued_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_seen timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT active_session_identity CHECK (revoked_at IS NOT NULL OR public_id IS NOT NULL);
ALTER TABLE installations ADD COLUMN verified_at timestamptz;
ALTER TABLE challenges DROP CONSTRAINT challenges_purpose_check;
ALTER TABLE challenges ADD CONSTRAINT challenges_purpose_check CHECK (purpose IN ('registration','reset','enrollment'));

CREATE TABLE phone_challenges (
  nonce opaque_id PRIMARY KEY,
  binding bytea NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '2 minutes'
);
CREATE INDEX phone_challenge_expiry ON phone_challenges(expires_at);

-- A null result is a terminal cancellation of an uncommitted request.
CREATE TABLE home_receipts (
  account_id opaque_id NOT NULL,
  installation_id opaque_id NOT NULL,
  request_id opaque_id NOT NULL,
  fingerprint bytea,
  home_id opaque_id REFERENCES homes,
  owner_only boolean NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id,installation_id,request_id),
  FOREIGN KEY (installation_id,account_id) REFERENCES installations(id,account_id),
  CHECK ((result IS NULL) = (fingerprint IS NULL) AND (home_id IS NULL) = (result IS NULL))
);
