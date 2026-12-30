# CoolLamp Home API ingress

The dedicated `coollamp-home-api` connector runs inside the Ubuntu guest. It uses outbound HTTP/2 to Cloudflare. The Windows host's existing connectors are independent. Route only `api.coollamp.us` to `http://127.0.0.1:4320` with the original Host header. Leave the path empty so Nginx can match exact routes. Never route to the Fastify listener directly.

- `/etc/nginx/conf.d/coollamp.conf` is the only enabled Nginx site. Disable the distribution's default site before starting Nginx. Run `sudo nginx -t` before reloading. Keep all listeners on loopback.
- `/etc/systemd/system/coollamp-tunnel.service` reads the tunnel-specific credential via systemd. Provision `/etc/coollamp/tunnel` through `systemd-creds encrypt --with-key=host --name=tunnel - /etc/coollamp/tunnel` from secure stdin. Keep the token outside command lines, backups and source control. On a replacement VM re-enroll a connector.
- Check connector readiness with `curl -fsS http://127.0.0.1:49312/ready` inside the VM. Verify the server separately using `curl -fsS http://127.0.0.1:4319/health`.
- Run `check-origin.py` with Python 3 inside the VM before publication. It uses reserved test addresses to exercise request validation and throttling. Allow two minutes between runs for the mail limit to drain.
- After publication run `node mobile-v3/checks/public-home-api.mjs` from the repository root. This probes TLS and the two Capacitor origins using the app client. It does not log in, issue a code or access household records.

The origin accepts the original HTTPS scheme and client IP supplied by the local tunnel. CORS is limited to Capacitor's iOS and Android origins. Other clients can omit Origin, so the server must authenticate every protected operation independently. The API uses bearer tokens and does not rely on cookies. New registrations and password resets are public, rate-limited operations. Email codes still require the originating challenge ID. The account provider features require their environment settings. Development, migration, device, metrics and debug routes remain excluded.

## Coordinated upgrade for migration 003

The phone-proof release requires a matching app, gateway and database. Existing sessions are retired, verified account and Home records stay in place, and existing installations require mailbox approval once. Stage a backup and test restore first. Pause ingress and stop the old API and mail worker before applying migration 003 under the schema owner. Apply `runtime-grants.sql` with psql using `-v ON_ERROR_STOP=1 -v runtime_role=coollamp_runtime` as owner. Verify role separation and a non-writable search path. The file grants required table rights and does not revoke pre-existing excess grants.

For an isolated native staging deployment use a dedicated hostname `staging-api.coollamp.us` with its own TLS route, database, tunnel and delivery sandbox. Replace the production hostname in the staging Nginx site and the staging check script. Keep the production configuration unchanged. The origin script must run only against a dedicated test stack with its own rate budgets.

Check routes, enrollment, session removal, invitation cancellation and request resolution in staging. Scheme, host, CORS and mail throttles must remain in place. After migration, keep pre-proof binaries offline. Prefer a forward fix. Any restore must be isolated with outbound mail disabled until revocations, password revisions and pending jobs are reconciled. Never restore an earlier session to active use.

## Account providers and passkeys

Use the same staging hostname in the gateway, the provider callback registration, the Home API settings and the signed app. Apply migrations 007–011 and the runtime grants before enabling the features. Verify signup, returning sign-in, deferred email verification and phone approval with test accounts. The exact provider open and GET callback routes carry query parameters. Apple's browser callback accepts a form POST. Keep access logs disabled, including at the tunnel and any external edge logging layer for these paths.

Passkeys also require an HTTPS `/.well-known/apple-app-site-association` response on the relying-party host. Serve the signed app's exact team and bundle ID as a `webcredentials.apps` entry and sign the app with the matching associated-domain entitlement. Serve the association document as JSON without redirects and validate it before attempting passkey enrollment on a phone.

## Rollback

Stop the dedicated connector with `sudo systemctl stop coollamp-tunnel` to isolate the gateway. For a permanent rollback remove only the matching published application route and its DNS record in Cloudflare. The API, existing data, backups, Resend DNS and unrelated tunnels can remain in place. Recheck the exact route list after each server change.
