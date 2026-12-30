-- A null deadline denotes a durable Home membership invitation.
-- Keep historical deadlines so invitations already closed under the old policy stay closed.
ALTER TABLE invitations
  ALTER COLUMN expires_at DROP NOT NULL,
  ALTER COLUMN expires_at DROP DEFAULT;

UPDATE invitations
SET expires_at = NULL
WHERE consumed_at IS NULL
  AND cancelled_at IS NULL
  AND expires_at > transaction_timestamp();
