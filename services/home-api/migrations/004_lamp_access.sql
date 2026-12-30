-- Directory metadata is local to a Home. A device ID is not proof of ownership.
CREATE TABLE home_lamps (
  home_id opaque_id NOT NULL REFERENCES homes,
  device_id text NOT NULL CHECK (device_id ~ '^[0-9a-f]{12}$' AND device_id <> '000000000000'),
  name display_label NOT NULL,
  room text NOT NULL CHECK (octet_length(room) <= 64),
  style text NOT NULL CHECK (style ~ '^[a-z0-9-]{1,32}$'),
  PRIMARY KEY (home_id,device_id)
);

ALTER TABLE memberships ADD COLUMN invitation_id opaque_id UNIQUE REFERENCES invitations;
UPDATE memberships AS m SET invitation_id=(
  SELECT i.id FROM invitations i JOIN accounts a ON a.email=i.recipient_email
  WHERE i.home_id=m.home_id AND a.id=m.account_id AND i.consumed_at IS NOT NULL
  ORDER BY i.consumed_at DESC LIMIT 1
) WHERE m.role='member' AND m.revoked_at IS NULL;

CREATE TABLE lamp_recipients (
  installation_id opaque_id PRIMARY KEY REFERENCES installations,
  key_id opaque_id UNIQUE NOT NULL,
  public_key text UNIQUE NOT NULL
);

ALTER TABLE home_grants ADD UNIQUE (id,home_id,installation_id);
CREATE TABLE lamp_deliveries (
  id opaque_id PRIMARY KEY,
  home_id opaque_id NOT NULL,
  device_id text NOT NULL,
  grant_id opaque_id NOT NULL,
  installation_id opaque_id NOT NULL REFERENCES lamp_recipients,
  phone text NOT NULL CHECK (phone ~ '^[a-f0-9]{16}$'),
  request_id text NOT NULL CHECK (request_id ~ '^[a-f0-9]{16}$'),
  revoke_id text NOT NULL CHECK (revoke_id ~ '^[a-f0-9]{16}$'),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '2 minutes',
  envelope jsonb,
  confirmed_at timestamptz,
  removed_at timestamptz,
  FOREIGN KEY (home_id,device_id) REFERENCES home_lamps,
  FOREIGN KEY (grant_id,home_id,installation_id) REFERENCES home_grants(id,home_id,installation_id),
  CHECK (envelope IS NULL OR (confirmed_at IS NULL AND removed_at IS NULL))
);
-- Reuse the same physical slot only after confirmed removal for this exact
-- Home, lamp and installation. Each new invitation creates a fresh epoch.
CREATE UNIQUE INDEX live_lamp_phone ON lamp_deliveries(phone) WHERE removed_at IS NULL;
CREATE INDEX prior_lamp_phone ON lamp_deliveries(home_id,device_id,installation_id,removed_at);
CREATE UNIQUE INDEX pending_lamp_access ON lamp_deliveries(grant_id,device_id) WHERE removed_at IS NULL;
CREATE INDEX lamp_access_by_home ON lamp_deliveries(home_id) WHERE removed_at IS NULL;
