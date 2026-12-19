# CoolLamp 2.0 household development slice

This development implementation exercises the household flow with fixture data.
Production deployment, real lamp grants and two-phone hardware acceptance
remain future work.

## What is implemented

- Settings -> **People & access** in the CoolLamp 2.0 redesign.
- Separate account, Home membership, and app-installation records.
- A server-side development account flow with verified email/password
  registration, password login and reset, revocable sessions, per-phone
  installation registration, and pending-invitation recovery after reinstall.
- Trusted-provider boundaries for Apple, Google, and Facebook. Provider subject
  identifiers remain distinct from email, and a matching email never silently
  links an existing account.
- Explicit multi-Home creation and switching. A new phone joins an account and
  receives only non-revoked per-Home installation grants; login never invents a
  new Home or restores a revoked Home grant.
- Single-use, seven-day, recipient-bound Member invitations.
- One Home join that populates the redesign's master Devices directory and
  displays shared groups with stable device and group IDs.
- Member power, brightness, and effect commands through the development
  service. Each request is Home-, installation-, and target-bound, retained by
  request ID, and confirmed by a saved receipt plus fresh state.
- Owner-only invitation, one-phone revocation, and whole-membership revocation.
- Explicit offline-target and stale-authorization failures. No command is
  queued for later and an ambiguous final response is reconciled by receipt
  lookup rather than replay.
- Browser-preview session persistence. Native builds use the existing
  `LampNetwork.credential` Keychain/Android Keystore boundary for the service
  session; the installation identity remains independently hardware-backed.
- A read-only existing-installation payload that preserves canonical device
  IDs, names, Rooms, and group membership. The owner keeps the redesign's
  existing local control route; a member sees only service-authorized records.

The service supports `lamp`, `superlamp`, `strip`, `matrix`, `bridge`, and
`coordinator` inventory kinds. This first control adapter exercises lamp-style
power, brightness, and effect state only.

## Existing implementation trace

Usable now:

- `mobile/src/installation-identity.js` and both native `LampNetworkPlugin`
  implementations provide a distinct per-phone installation identity backed by
  a non-exportable signing key.
- `mobile/src/home-access-client.js` and `people-access.js` provide strict,
  credential-free read models and safe recipient wording, but their shipping
  provider remains null and read-only.
- `mobile/src/household.js`, `LampHousehold.*`, and
  `LampHouseholdAdapter.ino` provide a valuable directly reachable CoolLamp
  primitive: up to eight independently revocable phone secrets, protected BLE
  invitation creation, replay fences, and authenticated command replies.
- `mobile-v3` already has working personal inventory, Rooms, group controls,
  Wi-Fi/Bluetooth reconnection, and confirmed device readback. This slice adds
  shared Home state without changing the public `mobile/` app.

Still missing for a real Lisa test:

1. Production mail and Apple/Google/Facebook adapters, passkey
   registration/assertion, a breached-password blocklist, production Argon2id
   parameters, abuse controls, in-app account deletion, and an
   account/provider recovery review. The
   preview returns codes only because its server is loopback-only development
   infrastructure.
2. A contract-complete Home authority that emits the v1 mutation requests,
   receipts, snapshots, invalidations, authority generations, and binding
   epochs. The development JSON service exercises the security relationships
   but is not that authority.
3. Native implementations of the now-defined household envelope interface.
   The development slice has an installation-bound opaque relay and a
   `LampHousehold` compatibility adapter, but the iOS/Android key-agreement
   methods and protected-Bluetooth RPC binding are not yet wired into a build.
4. Bridge forwarding for mesh-only products. The existing Heltec OWNER password
   and fleet key are not household membership.
5. Real group and Scene command adaptation for a member. Groups are visible in
   this slice; only individual device commands use the development provider.
6. A persistent production database, audit/event log, rate limiting, account
   recovery, key rotation, notification delivery, and security review.
7. An authenticated outbound Home session and remote relay. No control-while-
   away claim exists yet.
8. Native iOS/Android build, two real phones, real lamp, WAN isolation,
   wrong-Home LAN, weak-network, offline-target, reinstall, and endurance runs.

## Passkey decision

Use passkeys as the default production sign-in. The service should generate a
fresh WebAuthn challenge, store the account's credential ID/public key/sign
counter and relying-party facts, and verify assertions server-side. The Apple
device/authenticator retains the private key. The iOS app needs the production
service's relying-party domain in its `webcredentials` Associated Domains
entitlement. Provide a reviewed recovery route and allow more than one passkey
per account; never treat sign-in alone as Home authorization.

The unauthenticated `development-sign-in` endpoint has been removed. The
loopback preview exposes eight-digit development verification/reset codes in
the response so its UI can exercise the lifecycle without a mail account. If
that development flag is disabled, registration and reset fail closed unless a
mail-delivery adapter is configured. Password records use salted scrypt in the
development database; production should use reviewed Argon2id settings and a
separate secret-management boundary.

Production must also supply a stable `COOLLAMP_AUTH_CHALLENGE_SECRET` through a
secret manager so outstanding codes survive a service restart. The loopback
preview intentionally generates an ephemeral secret when that variable is not
set.

Apple, Google, and Facebook login routes accept only assertions returned by an
injected server-side verifier. No provider is configured in this branch, and
the UI keeps those buttons disabled. Email is the visible account name, while
the service uses an opaque account ID and each provider's stable subject as the
durable identities. Provider linking requires an already authenticated account.

References:

- [Apple: Supporting passkeys](https://developer.apple.com/documentation/authenticationservices/supporting-passkeys)
- [Apple: Keychain services](https://developer.apple.com/documentation/security/keychain-services)
- [OWASP: Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

## Run locally

Run from the repository root.

```sh
node mobile-v3/dev-service/server.mjs
```

Start the preview in another shell.

```sh
node mobile/node_modules/vite/bin/vite.js mobile-v3 --config mobile-v3/vite.config.mjs --host 127.0.0.1
```

The browser development service defaults to `127.0.0.1:4317`. Set
`COOLLAMP_HOUSEHOLD_SERVICE_URL` when building the preview for another
loopback address or port. Fixture data is saved under the ignored
`dev-service/.data/` directory. The JSON store writes atomically and saves
a SHA-256 hash of each bearer session.

## Production VM handoff

Native previews target `https://api.coollamp.us` for password accounts, sessions and Home membership.
The live server does not yet implement provider login, inventory migration or device commands.
The development server implements additional fixture routes. Keep its sessions separate.
See the Home API deployment notes under `services/home-api/deploy`.

Keep the development server local. The production VM should
use a stable TLS domain, a reverse proxy, passkey/WebAuthn endpoints,
and a transactional database on a dedicated persistent volume. Run the service
as an unprivileged account. Permit only the proxy and administration network;
lamps and bridges initiate outbound authenticated sessions, with no inbound
port forwards to product web interfaces.

Back up the database using an encrypted, authenticated backup tool to storage
outside the VM. Retain several generations. A scheduled backup is not accepted
until a clean replacement VM restores it and verifies account, membership,
installation, invitation, revocation, resource, receipt, and authorization
revision continuity. Record recovery time and never copy Home or device
credentials into the test report.

## Evidence recorded in this slice

Automated development fixtures verify:

- local registration does not retain plaintext passwords or verification
  codes, and no Home is created until the user explicitly creates one;
- a second installation sees the same owned/shared Home directory without
  duplicating a Home, while a revoked per-Home phone grant stays revoked;
- password reset is enumeration-resistant, single-use, and revokes existing
  sessions; the password policy accepts long passphrases without composition
  rules;
- provider subjects survive email changes, matching email cannot silently link
  an identity, and provider linking requires an authenticated account;

- owner migration preserves device IDs, Rooms, and group membership;
- a member recovers one invitation after sign-in, joins once, sees stable
  inventory, changes an effect, and the owner reads the changed state;
- session restore keeps access without another join;
- members cannot invite people;
- wrong Home, expired invitation, reused invitation, one-phone revocation, and
  whole-membership revocation are denied;
- an offline target remains unavailable and receives no queued command; and
- a lost final command response is reconciled to one saved execution.

These automated results cover service and app fixtures. Physical lights,
two phones, offline local control, and away-network control need separate tests.

## Confidential grant relay now defined

The service can now register a recipient installation's public envelope key,
create one delivery per directly supported lamp, expose that work only to a
Home owner/admin, and store only the returned opaque envelope. The recipient
installation is the only installation that can download it. A delivery becomes
complete only after the app imports the grant into its native vault and obtains
verified signed state from the lamp. Delivered, expired, and revoked ciphertext
is removed from the development database.

`DirectHouseholdGrantAdapter` deliberately reuses the existing lamp protocol:
it reads the current household revision over protected Bluetooth, creates the
per-phone grant using that exact revision, verifies the returned device and
phone binding, seals the grant for the invited installation, then adopts it and
performs the existing authenticated local read on the recipient phone. The
AlienJoe-shaped service never receives the grant plaintext or lamp secret.

The native envelope contract uses `P256-HKDF-SHA256-A256GCM`:

- each installation owns a non-exportable P-256 key-agreement private key and
  publishes its 65-byte uncompressed public point as unpadded base64url;
- the sender creates an ephemeral P-256 key and derives the 32-byte AES key with
  HKDF-SHA-256 from the ECDH secret, using SHA-256 of the canonical binding as
  salt and `CoolLamp household grant envelope v1` as HKDF info;
- AES-256-GCM uses a fresh 12-byte nonce, the canonical binding UTF-8 bytes as
  additional authenticated data, and appends the 16-byte tag to ciphertext; and
- the binding fixes Home, delivery, invitation, lamp, recipient installation,
  lamp phone ID, one-shot lamp request ID, recipient key ID/generation, and
  expiry. Substitution causes rejection before import.

This branch implements and tests the JavaScript/service boundary only. The
native key generation, seal/open methods, protected-Bluetooth bridge, and real
two-phone test remain explicit gates; browser-preview keys are not production
credentials.

## Next physical gate

After the production authority and per-lamp adapter exist:

1. Record the owner's current stable Home/device/group IDs and visibly control a real
   lamp before connecting the Home record.
2. Connect the existing Home without resetting, renaming, regrouping, updating,
   or recommissioning a product; visibly control it again from the owner's phone.
3. Invite a member on a separate freshly installed iPhone and record the one-join
   flow without lamp passwords or pairing.
4. Change a real lamp effect from the member's phone and confirm the exact result and
   fresh state on both phones.
5. Relaunch both apps, then disable only the router's Internet uplink and repeat
   local control.
6. Run member-admin denial, wrong-Home, expired/reused invitation, one-phone and
   membership revocation, offline target, weak Wi-Fi, and lost-request/final-
   reply cases before making a Lisa-ready claim.
7. Test remote control from cellular separately only after the outbound
   Home relay is implemented.
