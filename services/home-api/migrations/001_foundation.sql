CREATE DOMAIN opaque_id AS text CHECK (VALUE ~ '^[0-9a-f]{32}$' AND VALUE <> repeat('0',32));
CREATE DOMAIN display_label AS text CHECK (octet_length(VALUE) BETWEEN 1 AND 64 AND btrim(VALUE) <> '' AND VALUE !~ '[[:cntrl:]]');

CREATE TABLE accounts (
  id opaque_id PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND octet_length(email) <= 254),
  display_name display_label NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE identities (
  provider text NOT NULL CHECK (provider IN ('password','google','apple','facebook')),
  subject text NOT NULL CHECK (octet_length(subject) BETWEEN 1 AND 512),
  account_id opaque_id NOT NULL REFERENCES accounts,
  password_hash text,
  password_revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (provider, subject),
  CHECK ((provider = 'password') = (password_hash IS NOT NULL)),
  CHECK (provider <> 'password' OR subject = account_id)
);

CREATE TABLE installations (
  id opaque_id PRIMARY KEY,
  account_id opaque_id NOT NULL REFERENCES accounts,
  key_id opaque_id NOT NULL UNIQUE CHECK (id <> key_id),
  generation integer NOT NULL CHECK (generation = 1),
  thumbprint text NOT NULL UNIQUE CHECK (thumbprint ~ '^[0-9a-f]{64}$'),
  display_name display_label NOT NULL,
  UNIQUE (id, account_id)
);

CREATE TABLE sessions (
  digest bytea PRIMARY KEY CHECK (length(digest) = 32),
  installation_id opaque_id NOT NULL,
  account_id opaque_id NOT NULL,
  FOREIGN KEY (installation_id, account_id) REFERENCES installations(id,account_id),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  revoked_at timestamptz
);
CREATE INDEX sessions_account ON sessions(account_id) WHERE revoked_at IS NULL;

CREATE TABLE homes (
  id opaque_id PRIMARY KEY,
  name display_label NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  authorization_revision integer NOT NULL DEFAULT 1 CHECK (authorization_revision BETWEEN 1 AND revision),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE memberships (
  id opaque_id PRIMARY KEY,
  home_id opaque_id NOT NULL REFERENCES homes,
  account_id opaque_id NOT NULL REFERENCES accounts,
  role text NOT NULL CHECK (role IN ('owner','member')),
  revoked_at timestamptz,
  UNIQUE (id,home_id,account_id)
);
CREATE UNIQUE INDEX active_membership ON memberships(account_id,home_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX active_owner ON memberships(home_id) WHERE role = 'owner' AND revoked_at IS NULL;

-- Retain revoked grants. Logging in again cannot recreate this membership/phone pair.
CREATE TABLE home_grants (
  id opaque_id PRIMARY KEY,
  membership_id opaque_id NOT NULL,
  home_id opaque_id NOT NULL,
  account_id opaque_id NOT NULL,
  installation_id opaque_id NOT NULL,
  revoked_at timestamptz,
  UNIQUE (membership_id,installation_id),
  FOREIGN KEY (membership_id,home_id,account_id) REFERENCES memberships(id,home_id,account_id),
  FOREIGN KEY (installation_id,account_id) REFERENCES installations(id,account_id)
);

CREATE VIEW active_access AS
  SELECT g.*, m.role FROM home_grants g JOIN memberships m ON m.id=g.membership_id
  WHERE m.revoked_at IS NULL AND g.revoked_at IS NULL;

CREATE TABLE invitations (
  id opaque_id PRIMARY KEY,
  home_id opaque_id NOT NULL REFERENCES homes,
  inviter_id opaque_id NOT NULL REFERENCES accounts,
  recipient_email text NOT NULL,
  recipient_name display_label NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  consumed_at timestamptz,
  cancelled_at timestamptz,
  CHECK (consumed_at IS NULL OR cancelled_at IS NULL)
);

CREATE TABLE challenges (
  id opaque_id PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('registration','reset')),
  email text NOT NULL,
  account_id opaque_id REFERENCES accounts,
  pending jsonb,
  reset_revision bigint,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  used_at timestamptz,
  CHECK (used_at IS NULL OR pending IS NULL)
);

CREATE TABLE auth_limits (
  bucket bytea PRIMARY KEY,
  attempts integer NOT NULL,
  until_at timestamptz NOT NULL
);
CREATE INDEX expired_limits ON auth_limits(until_at);
CREATE INDEX expired_signups ON challenges(expires_at) WHERE pending IS NOT NULL;

CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  event text NOT NULL,
  actor_id opaque_id NOT NULL REFERENCES accounts,
  home_id opaque_id REFERENCES homes,
  target_id opaque_id
);

CREATE TABLE outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic text NOT NULL CHECK (topic IN ('auth-mail','home-access')),
  challenge_id opaque_id UNIQUE REFERENCES challenges,
  home_id opaque_id REFERENCES homes,
  revision integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CHECK ((topic = 'auth-mail') = (challenge_id IS NOT NULL)),
  CHECK ((topic = 'home-access') = (home_id IS NOT NULL AND revision IS NOT NULL))
);
CREATE INDEX pending_work ON outbox(topic,id) WHERE delivered_at IS NULL;
