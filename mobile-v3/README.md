# CoolLamp 2.0 redesign preview

This preview contains the Home and Devices experience, nearby lamp setup, solo and group controls, and the firmware update manager. Use the browser for layout and development fixtures. Use the native iPhone preview for real Wi-Fi, Bluetooth, and lamp-control testing.

## Run and test

Use Node.js 22 or newer and pnpm. Run the following from the repository root.

```sh
pnpm --dir mobile install --frozen-lockfile
node --test mobile-v3/tests/*.test.mjs
node mobile/node_modules/vite/bin/vite.js build mobile-v3 --config mobile-v3/vite.config.mjs
```

To open the browser preview locally, run the following and open the local address Vite prints.

```sh
node mobile/node_modules/vite/bin/vite.js mobile-v3 --config mobile-v3/vite.config.mjs --host 127.0.0.1
```

Native Capacitor builds use `https://api.coollamp.us` for accounts and Home membership. Browser previews use the local development service at `http://127.0.0.1:4317`. The build-time `COOLLAMP_HOUSEHOLD_SERVICE_URL` override supports loopback testing. Leave it unset for live builds. Live and test sign-ins use separate native credential entries. Never enter a real password in the fixture service.

For isolated native acceptance, explicitly build with `COOLLAMP_HOUSEHOLD_SERVICE_URL=https://staging-api.coollamp.us` and a dedicated staging bundle ID. This selects the full protected protocol, shows a staging warning and uses a separate session credential. Provision the staging host, separate database, keys and test mailbox before use. The build override does not provision anything. Never enter production credentials there.

## Testing accounts and lamp setup

Normal native builds use the account screen. The device-only modes `device-test` and `first-lamp-test` retain the local setup flow and omit account actions. Use the dedicated staging origin and an isolated bundle for combined tests. Never install a test build over a user's existing Redesign Preview or Accounts app.

### iOS test app icons

When building each test app, use its existing bundle identifier and set `ASSETCATALOG_COMPILER_APPICON_NAME` to the matching asset. The regular CoolLamp app uses `AppIcon`.

| Test app | Bundle identifier | Primary icon |
| --- | --- | --- |
| Lamp RC | `com.coollamp.controller.preview.release-acceptance` | `AppIconAcceptance` (magenta RC) |
| CoolLamp Staging | `com.coollamp.controller.preview.staging` | `AppIconStaging` (amber STG) |
| CoolLamp Redesign Preview | `com.coollamp.controller.preview` | `AppIconRedesign` (purple UI) |
| CoolLamp Accounts | `com.coollamp.controller.preview.accounts` | `AppIconAccounts` (blue ACC) |
| CoolLamp First Lamp Test | `com.coollamp.controller.preview.onboarding` | `AppIconFirstLamp` (green 1ST) |

For the signed acceptance copy, set its iOS display name to `Lamp RC` and use the iOS release web assets.

The account build separates newly paired owner lamps, observations and room labels by environment, installation and Home. Switching to a member Home unloads owner inventory. People & access offers one-lamp migration after verifying a saved connection. The original records remain intact. A separate iOS bundle cannot read another preview’s private storage. Connect the lamp under Devices in the new preview first if it has no local record. A saved Home can reopen during an outage, but its display labels do not authorize a lamp command. Sign-out, session expiry and confirmed loss of membership clear stale access.

Test Home membership and lamp access on isolated staging with two phones and a spare lamp. Confirm control and revocation on the lamp itself. The local browser fixture signs a removed member out, while the protected API allows their session to continue for other Homes.

## iOS release builds

From the repository root, run these commands to build the redesign for the existing CoolLamp iOS app.

```sh
pnpm --dir mobile install --frozen-lockfile
pnpm --dir mobile test:ios-release
pnpm --dir mobile build:ios-release
pnpm --dir mobile exec cap sync ios
```

The iOS build check and TestFlight upload use this release target. It uses the regular app ID `com.coollamp.controller`, the existing App Store icon, and the live Accounts endpoint on iOS. It rejects preview imports, private firmware, staging profiles, and any Home API override. Run the native release build with the regular app's signing on a Mac. Validate production Accounts separately before distributing the app.

## Native preview and local test inputs

The iOS preview uses the checked-in Capacitor native project and its LampNetwork plugin. In a separate local checkout, set the Capacitor app name to `CoolLamp Redesign Preview` and use `com.coollamp.controller.preview` as the bundle ID in both the Capacitor and Xcode configuration. With the web directory set to `dist`, build from the repository root and copy the preview assets into the native project.

```sh
node mobile/node_modules/vite/bin/vite.js build mobile-v3 --config mobile-v3/vite.config.mjs --outDir ../mobile/dist --emptyOutDir
pnpm --dir mobile exec cap copy ios
```

Open the iOS project on a Mac and select your development team to sign and install the preview. Choose the preview build number in the local Xcode configuration.

### First-lamp iPhone test

Use `--mode first-lamp-test` with the same Vite build command for an isolated, fixture-free Redesign Preview that tests permission-based nearby discovery. In that staged Preview’s `Info.plist`, remove `NSAccessorySetupKitSupports`, `NSAccessorySetupSupports`, `NSAccessorySetupBluetoothServices`, `NSAccessorySetupBluetoothNames`, and `NSAccessorySetupBluetoothCompanyIdentifiers` if present. Keep `NSBluetoothAlwaysUsageDescription` and the Local Network settings. Use the same Redesign Preview bundle ID to test migration of previously saved connections.

The phone can ask for its system Bluetooth permission before showing nearby lamps. Each newly discovered lamp still requires physical confirmation and a successful protected identity read to be saved. The standard build uses AccessorySetupKit, where Apple’s picker discovers unpaired lamps.

The default preview build starts with an empty Home. The following environment variables can point to local test data stored under the ignored `mobile-v3/.local/` directory.

- `COOLLAMP_PREVIEW_HOME_FILE` loads a JSON array of verified Home device records. Each record takes an `id` and `name`, plus optional `room`, `style`, `wifiAddress`, and `firmwareVersion`.
- `COOLLAMP_PREVIEW_GROUP_FILE` adds a known group’s legacy saved places for testing. Its JSON object has a `leaderId` and a `removals` array of records with `id`, `name`, and `address`.
- `COOLLAMP_PREVIEW_PRIVATE_UPDATE_FILE` loads a local offer JSON for one device. Its fields are `deviceId`, `fromVersion`, `version`, `sha256`, `size`, `manifest`, and `assetUrl`. Keep the associated `CoolLamp.ino.bin` beside that JSON in the same ignored directory and set `assetUrl` to `./private-update/CoolLamp.ino.bin`. A lamp with a configured device-owned preview update can also advertise the update over its authenticated LAN API.

Keep household imports, private binaries, development databases, generated bundles, and signing settings in local storage.
