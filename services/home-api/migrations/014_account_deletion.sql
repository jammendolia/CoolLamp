-- Retain a consumed invitation's lamp scope after its author is deleted.
-- Unaccepted invitations authored by the account are erased.
ALTER TABLE invitations ALTER COLUMN inviter_id DROP NOT NULL;

-- A response can be lost after commit. Retain only the requesting bearer
-- digest and the provider follow-up flag so that this request can be replayed.
CREATE TABLE account_deletion_receipts (
  session_digest bytea PRIMARY KEY CHECK (length(session_digest) = 32),
  apple_manual boolean NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day'
);

CREATE FUNCTION erase_coollamp_account(request_digest bytea)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  subject_id opaque_id;
  address text;
  apple_manual boolean;
  owned_homes text[];
  erased_targets text[];
BEGIN
  SELECT a.id,a.email INTO subject_id,address
  FROM sessions s JOIN accounts a ON a.id=s.account_id
  WHERE s.digest=request_digest AND s.revoked_at IS NULL AND s.expires_at>now()
    AND s.last_seen>now()-interval '7 days'
    AND coalesce(s.reauthenticated_at,s.issued_at)>now()-interval '15 minutes';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account deletion requires a recent sign-in';
  END IF;

  SELECT ARRAY(SELECT m.home_id FROM memberships m
    WHERE m.account_id=subject_id AND m.role='owner' AND m.revoked_at IS NULL) INTO owned_homes;
  IF EXISTS (SELECT 1 FROM memberships m
       WHERE m.home_id=ANY(owned_homes) AND m.account_id<>subject_id AND m.revoked_at IS NULL)
     OR EXISTS (SELECT 1 FROM lamp_deliveries d WHERE d.home_id=ANY(owned_homes) AND d.removed_at IS NULL)
     OR EXISTS (SELECT 1 FROM memberships m
       WHERE m.account_id=subject_id AND m.role='member' AND m.revoked_at IS NULL)
     OR EXISTS (SELECT 1 FROM lamp_deliveries d JOIN home_grants g ON g.id=d.grant_id
       WHERE g.account_id=subject_id AND d.removed_at IS NULL) THEN
    RAISE EXCEPTION 'Account deletion access checks have not completed';
  END IF;

  SELECT EXISTS (SELECT 1 FROM identities i WHERE i.account_id=subject_id AND i.provider='apple')
    INTO apple_manual;

  SELECT ARRAY(
    SELECT subject_id
    UNION SELECT i.id FROM installations i WHERE i.account_id=subject_id
    UNION SELECT m.id FROM memberships m WHERE m.account_id=subject_id
    UNION SELECT g.id FROM home_grants g WHERE g.account_id=subject_id
    UNION SELECT d.id FROM lamp_deliveries d JOIN home_grants g ON g.id=d.grant_id WHERE g.account_id=subject_id
    UNION SELECT i.id FROM invitations i WHERE i.recipient_email=address OR i.inviter_id=subject_id
  ) INTO erased_targets;

  DELETE FROM audit_events a
  WHERE a.actor_id=subject_id OR a.home_id=ANY(owned_homes) OR a.target_id=ANY(erased_targets);
  DELETE FROM outbox o
  WHERE o.home_id=ANY(owned_homes) OR o.challenge_id IN (
    SELECT c.id FROM challenges c WHERE c.account_id=subject_id OR c.email=address
  );
  DELETE FROM challenges c WHERE c.account_id=subject_id OR c.email=address;

  DELETE FROM provider_registrations p
  WHERE EXISTS (SELECT 1 FROM identities i
                WHERE i.account_id=subject_id AND i.provider=p.provider AND i.subject=p.subject)
     OR p.installation->>'id' IN (SELECT i.id FROM installations i WHERE i.account_id=subject_id);
  DELETE FROM provider_oauth_attempts p
  WHERE EXISTS (SELECT 1 FROM identities i
                WHERE i.account_id=subject_id AND i.provider=p.provider AND i.subject=p.identity->>'subject');
  DELETE FROM passkey_challenges p
  WHERE p.account_id=subject_id
     OR p.installation_id IN (SELECT i.id FROM installations i WHERE i.account_id=subject_id);
  DELETE FROM account_passkeys p WHERE p.account_id=subject_id;
  DELETE FROM identities i WHERE i.account_id=subject_id;

  DELETE FROM lamp_deliveries d USING home_grants g
  WHERE d.grant_id=g.id AND (g.account_id=subject_id OR d.home_id=ANY(owned_homes));
  DELETE FROM home_grants g WHERE g.account_id=subject_id OR g.home_id=ANY(owned_homes);
  DELETE FROM memberships m WHERE m.account_id=subject_id OR m.home_id=ANY(owned_homes);
  UPDATE homes h SET revision=h.revision+1 WHERE NOT (h.id=ANY(owned_homes)) AND EXISTS (
    SELECT 1 FROM invitations i WHERE i.home_id=h.id AND i.consumed_at IS NULL AND i.cancelled_at IS NULL
    AND (i.recipient_email=address OR i.inviter_id=subject_id)
  );
  DELETE FROM invitations i
  WHERE i.home_id=ANY(owned_homes) OR (
    (i.recipient_email=address OR i.inviter_id=subject_id) AND
    NOT EXISTS (SELECT 1 FROM memberships m WHERE m.invitation_id=i.id)
  );
  UPDATE invitations i SET inviter_id=NULL WHERE i.inviter_id=subject_id;

  DELETE FROM home_receipts r WHERE r.account_id=subject_id OR r.home_id=ANY(owned_homes);
  DELETE FROM home_lamps l WHERE l.home_id=ANY(owned_homes);
  DELETE FROM homes h WHERE h.id=ANY(owned_homes);
  DELETE FROM lamp_recipients k USING installations i WHERE k.installation_id=i.id AND i.account_id=subject_id;
  DELETE FROM sessions s WHERE s.account_id=subject_id;
  DELETE FROM installations i WHERE i.account_id=subject_id;
  DELETE FROM accounts a WHERE a.id=subject_id;
  INSERT INTO account_deletion_receipts(session_digest,apple_manual) VALUES (request_digest,apple_manual);
  RETURN apple_manual;
END;
$$;

REVOKE ALL ON FUNCTION erase_coollamp_account(bytea) FROM PUBLIC;
