ALTER TABLE accounts ALTER COLUMN email DROP NOT NULL;
ALTER TABLE accounts ADD COLUMN pending_email text
  CHECK (pending_email = lower(btrim(pending_email)) AND octet_length(pending_email) BETWEEN 3 AND 254);
ALTER TABLE accounts ADD CONSTRAINT account_email_state CHECK ((email IS NULL) <> (pending_email IS NULL));

ALTER TABLE challenges DROP CONSTRAINT challenges_purpose_check;
ALTER TABLE challenges ADD CONSTRAINT challenges_purpose_check
  CHECK (purpose IN ('registration','reset','enrollment','email-verification'));
