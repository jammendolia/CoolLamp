-- Apply after migrations as schema owner in a dedicated database.
-- Supply the role identifier with psql -v runtime_role=... or the test fixture.
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON active_access,schema_versions TO :"runtime_role";
GRANT SELECT,INSERT ON accounts TO :"runtime_role";
GRANT INSERT ON audit_events TO :"runtime_role";
GRANT SELECT,INSERT ON home_receipts TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON phone_challenges TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON auth_limits TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON challenges,home_grants,homes,identities,installations,
  invitations,memberships,outbox,sessions TO :"runtime_role";
