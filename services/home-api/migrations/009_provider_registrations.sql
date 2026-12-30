-- A verified provider subject waiting for a CoolLamp email address.
CREATE TABLE provider_registrations (
  id opaque_id PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('apple','google','facebook')),
  subject text NOT NULL CHECK (octet_length(subject) BETWEEN 1 AND 512),
  installation jsonb NOT NULL CHECK (jsonb_typeof(installation)='object'),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes'
);
CREATE INDEX provider_registrations_expiry ON provider_registrations(expires_at);
