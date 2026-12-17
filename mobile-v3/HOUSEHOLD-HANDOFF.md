# CoolLamp 2.0 household development slice

This development implementation exercises the household flow with fixture data.
Production deployment, real lamp grants and two-phone hardware acceptance
remain future work.

## What is implemented

- Settings -> **People & access** in the CoolLamp 2.0 redesign.
- Separate account, Home membership, and app-installation records.
- A verified-email development sign-in that recovers pending invitations after
  App Store installation. It deliberately stands in for production passkeys.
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

1. A production account provider and passkey registration/assertion API.
2. A contract-complete Home authority that emits the v1 mutation requests,
   receipts, snapshots, invalidations, authority generations, and binding
   epochs. The development JSON service exercises the security relationships
   but is not that authority.
3. A confidential Home-to-`LampHousehold` compatibility adapter that creates
   and adopts a member's real per-lamp grants, stores each phone secret only in the
   native vault, and reports every target's signed fresh-state result.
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

The preview's email-only `development-sign-in` endpoint is a fixture. The
service binds to loopback and accepts browser requests from local origins.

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

The service defaults to `127.0.0.1:4317`. Set
`COOLLAMP_HOUSEHOLD_SERVICE_URL` when building the preview for another
loopback address or port. Fixture data is saved under the ignored
`dev-service/.data/` directory. The JSON store writes atomically and saves
a SHA-256 hash of each bearer session.

## Production VM handoff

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
