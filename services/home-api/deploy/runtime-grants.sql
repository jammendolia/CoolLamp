-- Apply after migrations as schema owner in a dedicated database.
-- Supply the role identifier with psql -v runtime_role=... or the test fixture.
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON active_access,schema_versions TO :"runtime_role";
GRANT SELECT,INSERT ON accounts TO :"runtime_role";
GRANT UPDATE (email,pending_email) ON accounts TO :"runtime_role";
GRANT SELECT,INSERT ON home_lamps,lamp_recipients TO :"runtime_role";
GRANT SELECT,INSERT ON home_inventory TO :"runtime_role";
GRANT UPDATE (revision,snapshot) ON home_inventory TO :"runtime_role";
GRANT SELECT ON member_lamp_scope TO :"runtime_role";
GRANT SELECT,DELETE ON account_deletion_receipts TO :"runtime_role";
GRANT EXECUTE ON FUNCTION erase_coollamp_account(bytea) TO :"runtime_role";
GRANT SELECT,INSERT ON invitation_lamps TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON lamp_deliveries TO :"runtime_role";
GRANT INSERT ON audit_events TO :"runtime_role";
GRANT SELECT,INSERT ON home_receipts TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON phone_challenges TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON passkey_challenges TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON passkey_reauth_challenges TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON account_passkeys TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON provider_oauth_attempts TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON provider_registrations TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON auth_limits TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON challenges,home_grants,homes,identities,installations,
  invitations,memberships,outbox,sessions TO :"runtime_role";
