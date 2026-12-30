# CoolLamp phone app

Update progress is shown in both Lamps and the selected lamp's Settings, even
while ordinary Settings controls are hidden during connection recovery. Both
views use `lamp-update-progress.js`: only confirmed receiver-written bytes fill
the model artwork and percentage. Download, cancellation, restart and unresolved
commit stages retain indeterminate progress. Existing callbacks refresh the
display; rendering adds no network requests or mutations. A global update hold
does not claim that the selected lamp is updating.

Phone Bluetooth transfer still requires CoolLamp in the foreground. A captured
1.15.0 receiver attempt stopped at 134,792/2,029,600 bytes when the user switched
apps (`app-hidden`), before a final commit was attempted. Sending stopped, while
receiver cancellation remains unconfirmed until a fresh protected read; the app
must not claim unchanged firmware or automatically restart installation. The
Settings view displays the stopped/checking result and keeps this receipt.

Reliable iOS background transfer is a separate native milestone. The current
JavaScript sender and pinned bridge do not provide a native transfer owner,
Core Bluetooth restoration or an enabled `bluetooth-central` background mode.
A finite UIKit background grant alone does not prove WKWebView continues the
sender. Before offering that capability, implement and test a native bounded
artifact/ACK/lease/receipt owner, expiry and restoration, exact foreground
reconciliation, and physical lock/app-switch/system-termination cases. Internet
and trusted-donor receivers run on the lamp once their installation starts.

Version 2.0.0 introduces the new Home, Lamps, Effects and Settings experience,
guided physical pairing, room names, group creation and adaptive effect controls.
The warm paper and olive design supports light, dark and system appearance,
native safe areas, reduced motion and large touch targets. iOS builds use the
redesigned interface in mobile-v3. Android builds use the interface in mobile.
Both use the shared lamp contracts.

Capacitor app with a bundled web interface, Wi-Fi discovery/control, and the community BLE plugin.
No cloud or Wi-Fi is required for Bluetooth control.
See [implementation and protocol](../docs/bluetooth-app.md).
See [multi-lamp app, discovery, design, and validation](../docs/app-1.4.md).
See [pairing removal, migration, recovery, and reconnection](../docs/recovery-and-center-setup.md).

## Development

Use Node 22 or newer and pnpm. Versions are locked in pnpm-lock.yaml.
The workspace uses a flat dependency layout to avoid directory-link traversal by Arduino IDE.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm exec cap sync
```

Use pnpm dev for local interface development. Browser Bluetooth support varies;
use the native app for iOS and Android validation.

## Android

After syncing, open android/ in Android Studio. Install its required SDK and JDK,
then build/run on a physical phone. Bluetooth scan/connect permissions are declared.
Android 12+ scanning uses neverForLocation; older versions may request location
permission for Bluetooth scanning.

## iOS

On a Mac with Xcode, install dependencies, run pnpm build:ios-release, sync iOS
with pnpm exec cap sync ios, and open ios/App/App.xcodeproj. Select a signing team and physical iPhone. Swift Package
Manager supplies dependencies; the Bluetooth usage description is included.
Bluetooth is not available in the iOS simulator.

The registered app ID is com.coollamp.controller and the Apple Team ID is
P3XKA54Q3B. Both Debug and Release use automatic signing for this team.
Signing credentials stay in the personal repository's Actions secrets. The
application does not embed Apple credentials.

### Build from Windows using GitHub Actions

The manually triggered `iOS build check` workflow uses a GitHub-hosted Mac to
test the web code, sync Capacitor, and compile the iPhone Release target without
signing. The shared App scheme is checked in for command-line builds.
After the source and workflow are pushed to GitHub's default branch, select
Actions > iOS build check > Run workflow. Build logs are retained for seven days.
GitHub runner usage may count toward the account's Actions allowance.

This check does not produce an installable app or upload to TestFlight. Distribution
still requires the registered Bundle ID, Apple Team ID, and signing credentials
configured in the build service. Never commit Apple private keys or certificates.

### TestFlight signing and upload

Run the `iOS TestFlight upload` workflow manually to build and validate an IPA
and upload it to Apple for processing. It does not submit
an App Store release or an external beta review. A read-only verification step
checks this exact marketing version and build number after upload and saves a
sanitized `testflight-status` artifact. Successful upload, Apple processing and
internal testing availability are reported separately. Existing internal groups
with access to all builds receive eligible builds automatically.

New firmware capabilities are discovered from the selected lamp. Rich effect
schemas, confirmed partial commands and separately saved effect tuning are
enabled only when advertised; older firmware retains its supported controls.
The firmware's private update animation is never a user-selectable effect.

In the personal `jammendolia/CoolLamp` repository, configure these Actions settings:

| Type | Name | Value |
| --- | --- | --- |
| Variable | APP_STORE_CONNECT_KEY_IDENTIFIER | G84MR42636 |
| Variable | APP_STORE_CONNECT_ISSUER_ID | c73e6da3-7393-4662-a7ac-d669ce8e68b4 |
| Secret | APP_STORE_CONNECT_PRIVATE_KEY | Entire downloaded Apple .p8 file, including BEGIN/END lines |
| Secret | CERTIFICATE_PRIVATE_KEY | A persistent RSA 2048-bit private key in PEM format, separate from the .p8 API key |

The open-source Codemagic CLI tools run on GitHub's Mac; a Codemagic account is
not needed. The signing step creates an Apple distribution certificate and App
Store provisioning profile if needed, reusing the certificate private key on later
builds. Do not regenerate that key for each build or revoke existing certificates
to resolve a failure. The API key needs permission to manage certificates/profiles.

The workflow uses build numbers `<workflow run number>.<attempt>`. Run numbers
increase across new runs; attempts increase on reruns. If builds are later uploaded
by another system, coordinate numbering before using this workflow again.

Both workflows and the app source must be pushed before they can run. Native
compilation, signing, and upload remain unverified until a hosted run succeeds.

References: [Codemagic CLI with GitHub Actions](https://blog.codemagic.io/deploy-your-app-to-app-store-with-codemagic-cli-tools-and-github-actions/),
[signing command](https://github.com/codemagic-ci-cd/cli-tools/blob/master/docs/app-store-connect/fetch-signing-files.md).

## Verification

Settings entry points use `appV2.openSettings(id, section)` for a single saved
lamp, or `chooseLight(section)` for the lamp chooser. Both use the same pinned
selection, 25-second deadline and cancellation lifecycle. The gear immediately
opens a target-specific loading sheet; a persistent live status and decorative
spinner stay visible while connecting and reading settings. Close cancels the
attempt, failures expose Try again, and stale completions cannot open another
lamp. Reduced-motion preferences stop the spinner. Progress has no invented
percentage or time estimate.

Settings reuse a verified active connection. Fresh, confirmed Wi-Fi is tried
first; when Wi-Fi evidence is stale, saved authorized Bluetooth is tried before
direct Wi-Fi and bounded mesh recovery. Successful direct Wi-Fi settings do not
require Bluetooth range. Only the explicit Bluetooth action forces that route.
The loading UI does not change authentication, target verification, route
selection or provision other lamps. `app-v2-navigation.test.js` exercises the
actual gear and mounted UI, including a 20-second wait, cancellation, late
completion, timeout and retry; the route tests cover Wi-Fi priority and fallback.
These changes require a new native app build and are not in TestFlight 61.1.

Transient busy responses on eight explicitly audited GET reads retry only on
the same fenced connection, at most six calls. POSTs, scans, enrollment, firmware
installation and uncertain network failures never retry. Wi-Fi Settings now has
one shared nine-second State/catalog budget inside the chooser's 25-second total;
individual native timeouts shrink with the remaining budget. CapacitorHttp offers
no cancellation operation, so late native responses are ignored rather than
claimed cancelled. A physical Node adapter test of the production client opened
Settings/catalog in 8.44 seconds with two parked readers; native iOS/Android
validation of this additional retry remains a separate gate.

pnpm test exercises the actual transport code with a fake radio: input boundaries,
effect consistency, notifications, reconnect, ordered writes, acknowledgments,
timeouts, stale callbacks and firmware errors.

Both native projects include the BLE plugin. They need their platform toolchains
for compilation and installation. A successful web build is not an APK or a signed
iOS application; mock tests cannot verify radio connectivity.

## Online firmware updates

The app reads installed/latest versions and update progress over Bluetooth. It offers Check for updates, Update now, and a persistent automatic-install toggle (off by default). The lamp itself needs internet-connected home Wi-Fi. Install updater firmware 1.2.0 manually once to enable this feature; older lamps remain controllable and show an upgrade explanation. Reconnect after the lamp restarts. See ../docs/github-updates.md for release and recovery details.
