# CoolLamp Home API

This package is the TypeScript and PostgreSQL foundation for the household service. It is separate from the loopback preview in `mobile-v3/dev-service`. The preview still uses its own data. No existing app, Home or installation has been migrated.

Read [the account and access contract](SECURITY-CONTRACT.md) and [coordinated upgrade procedure](deploy/README.md) before staging this revision. Older account previews require replacement.

## Verify locally

Use Node 22.19 or newer, pnpm, and PostgreSQL tools on PATH. From `services/home-api` run

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
```

Tests start disposable PostgreSQL clusters with SCRAM authentication on random loopback ports. Run as an unprivileged user able to run `initdb` and `pg_ctl`. The tests create their own credentials and remove their clusters on completion. They use a simulated identity provider and both in-memory and local TLS SMTP mailboxes. The HTTP compatibility test uses the redesign client from this checkout. The SMTP test launches the compiled service with isolated settings and a temporary certificate. It reads codes from captured email to complete registration and reset. No existing PostgreSQL service or internet account is needed.

## Run an isolated instance

Provide these values through the process environment. Never commit or print credentials.

- `DATABASE_URL` must point at a dedicated, initially blank PostgreSQL database. Use a PostgreSQL URI with explicit username, password, host and database, without query parameters. Use a numeric loopback address for local development. Remote connections require certificate verification.
- `COOLLAMP_AUTH_CHALLENGE_SECRET` must be 32 cryptographically random bytes encoded as 64 hex characters. Keep this key separate from the database and consistent across restarts. Changing it invalidates outstanding verification codes.
- `PORT` defaults to 4319. The HTTP process binds to IPv4 loopback only.

```sh
pnpm run build
pnpm run migrate
pnpm start
```

Run migrations with a schema owner. For a deployed service, grant the runtime role only required table and sequence access and use a restricted schema search path. Ship the migrations directory alongside dist. The migration command serializes changes, verifies checksums and runs pending SQL in a transaction. Add a new numbered migration for each change. Startup verifies the migration history. `GET /health` checks database connectivity.

## Local Resend sender on Windows

The local Resend commands use the current Windows user's Credential Manager entry for the service `CoolLamp.HomeAPI.Resend` and account `accounts@coollamp.us` via `@napi-rs/keyring`. Use a sending-only key restricted to `coollamp.us`. The credential stays outside the checkout. Other machines and service accounts need their own secret provisioning.

After building, leave all `COOLLAMP_SMTP_*` variables unset for these commands.

- `pnpm run check:resend` authenticates to `smtp.resend.com` over TLS on port 465 without sending a message.
- `pnpm run start:resend` starts the Home API with this sender. Supply the database and challenge secret and run migrations as above. Plain `pnpm start` uses the environment settings below.
- `pnpm run test:resend <recipient>` sends one real test email through the same SMTP transport without creating an account or a verification code. Use an authorized recipient. If the result is uncertain, check Resend's email log before retrying.

## Account email

The standalone service enables SMTP when fully configured. Leaving all SMTP settings unset keeps registration and password reset initiation disabled with HTTP 503. Partial or unrecognized SMTP settings prevent startup. The provider login endpoint still returns 503 until a verifier is installed. No environment setting exposes verification codes.

Use a verified sender address and dedicated SMTP credentials from the provider. Supply the following settings through the process environment using a secret manager. Keep passwords out of source control, command lines and chat.

| Setting | Value |
| --- | --- |
| `COOLLAMP_SMTP_HOST` | Provider SMTP hostname matching its certificate |
| `COOLLAMP_SMTP_PORT` | Defaults to 587 for required STARTTLS. Port 465 uses implicit TLS |
| `COOLLAMP_SMTP_TLS` | Optional `starttls` or `implicit`. For custom ports the default is `starttls` |
| `COOLLAMP_SMTP_USER` | SMTP username |
| `COOLLAMP_SMTP_PASSWORD` | Dedicated SMTP secret |
| `COOLLAMP_SMTP_FROM` | Single verified email address without a display name. The service adds CoolLamp |

After building, run `pnpm run check:smtp` with just the SMTP settings. It authenticates over TLS without sending a message. Restart the service with the database, challenge key and SMTP settings after applying migrations, including `002_mail_dispatch.sql`. A successful check does not establish sender approval or inbox delivery. Verify delivery separately with an authorized test inbox and confirm the sender domain's SPF, DKIM and DMARC configuration before rollout.

The worker claims one message at a time with a 30-second lease and a 10-second send timeout. Failed sends become eligible for retry after the lease ends. A retry uses the same code and Message-ID. An interrupted acknowledgment can still result in duplicate mail. Monitor the `auth-mail` rows in `outbox`. The `delivered_at` time records SMTP acceptance, while `discarded_at` records expired, used or superseded work. Neither confirms inbox placement. Never log message bodies, passwords or raw SMTP errors.

## Implemented behavior

- The account API accepts the preview's registration, verification, password login, reset, session and logout requests. Registration creates no Home. Passwords use Argon2id with 32 MiB, three iterations and one lane. Sessions last up to 30 days, expire after seven days of inactivity, require a sign-in within 15 minutes for management changes and are stored by token digest. A password reset invalidates existing sessions and other outstanding password resets.
- Registration and reset codes last ten minutes and permit five guesses. The database limits registration, reset and login attempts per normalized email and action. Auth mail is queued transactionally. The worker regenerates the code from the challenge ID and server key. Reset requests for unknown or provider-only accounts receive the same generic API response and generate no email.
- The provider interface accepts verified subjects for Apple, Google and Facebook. A matching email alone cannot link an existing account. Provider enrollment and explicit linking still require live integration.
- Home creation, listing, viewing, pending invitations, acceptance and removal use the preview routes. Only the owner can manage invitations and remove access. Invitations appear in the verified recipient's session for seven days. Owners can cancel a pending invitation. Issuing a replacement cancels the earlier invitation. There is no invitation email yet.
- Phone proof and mailbox approval grant a new installation access to active memberships. Existing revoked grants stay revoked on that installation. Removing a phone from one Home leaves other Homes intact. Removing the membership blocks every phone for that Home. The last owner phone is protected. Home changes enqueue authorization revisions for future device work. The API returns empty device and group lists. It has no physical device or command path.

## Before connecting real households

Verify live sender delivery. Implement and review provider verification and account linking, native proof verification on physical phones, stronger abuse controls, breached-password screening, session renewal, recovery and account deletion. The server verifies key possession, with no hardware attestation. An approved replacement phone receives access while its account membership remains active.

Complete the shared mutation and reconciliation protocol, authorization propagation, roster migration, and encrypted device grant integration. Review TLS ingress, origin policy, key management, monitoring, record retention, and encrypted backup restoration on a replacement AlienJoe VM. Verify the two-phone flow with physical lamps, offline LAN access and remote operation separately before accepting household control.
