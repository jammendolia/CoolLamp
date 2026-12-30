ALTER TABLE invitations
  ADD COLUMN lamp_access_mode text NOT NULL DEFAULT 'legacy'
    CHECK (lamp_access_mode IN ('legacy','all','selected')),
  ADD UNIQUE (home_id,id);

CREATE TABLE invitation_lamps (
  home_id opaque_id NOT NULL,
  invitation_id opaque_id NOT NULL,
  device_id text NOT NULL,
  PRIMARY KEY (invitation_id,device_id),
  FOREIGN KEY (home_id,invitation_id) REFERENCES invitations(home_id,id) ON DELETE CASCADE,
  FOREIGN KEY (home_id,device_id) REFERENCES home_lamps(home_id,device_id) ON DELETE CASCADE
);

CREATE VIEW member_lamp_scope AS
  SELECT m.id AS membership_id,m.home_id,l.device_id,coalesce(i.lamp_access_mode,'legacy') AS mode
  FROM memberships m JOIN home_lamps l ON l.home_id=m.home_id
  LEFT JOIN invitations i ON i.id=m.invitation_id AND i.home_id=m.home_id
  WHERE m.role='member' AND m.revoked_at IS NULL
    AND (i.lamp_access_mode IS NULL OR i.lamp_access_mode IN ('legacy','all') OR EXISTS (
      SELECT 1 FROM invitation_lamps s
      WHERE s.home_id=m.home_id AND s.invitation_id=i.id AND s.device_id=l.device_id
    ));

ALTER TABLE lamp_deliveries ADD COLUMN automatic boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT automatic OR (expires_at IS NULL AND accepted_at IS NOT NULL));
