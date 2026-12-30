ALTER TABLE provider_registrations
  ADD COLUMN provider_email text
  CHECK (provider_email = lower(btrim(provider_email)) AND octet_length(provider_email) BETWEEN 3 AND 254);
