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

See [Household development handoff](HOUSEHOLD-HANDOFF.md) for the local People & access test service and the boundary between its fixtures and real household control.

## Native preview and local test inputs

The iOS preview uses the checked-in Capacitor native project and its LampNetwork plugin. In a separate local checkout, set the Capacitor app name to `CoolLamp Redesign Preview` and use `com.coollamp.controller.preview` as the bundle ID in both the Capacitor and Xcode configuration. With the web directory set to `dist`, build from the repository root and copy the preview assets into the native project.

```sh
node mobile/node_modules/vite/bin/vite.js build mobile-v3 --config mobile-v3/vite.config.mjs --outDir ../mobile/dist --emptyOutDir
pnpm --dir mobile exec cap copy ios
```

Open the iOS project on a Mac and select your development team to sign and install the preview. Choose the preview build number in the local Xcode configuration.

The default preview build starts with an empty Home. The following environment variables can point to local test data stored under the ignored `mobile-v3/.local/` directory.

- `COOLLAMP_PREVIEW_HOME_FILE` loads a JSON array of verified Home device records. Each record takes an `id` and `name`, plus optional `room`, `style`, `wifiAddress`, and `firmwareVersion`.
- `COOLLAMP_PREVIEW_GROUP_FILE` adds a known group’s legacy saved places for testing. Its JSON object has a `leaderId` and a `removals` array of records with `id`, `name`, and `address`.
- `COOLLAMP_PREVIEW_PRIVATE_UPDATE_FILE` loads a local offer JSON for one device. Its fields are `deviceId`, `fromVersion`, `version`, `sha256`, `size`, `manifest`, and `assetUrl`. Keep the associated `CoolLamp.ino.bin` beside that JSON in the same ignored directory and set `assetUrl` to `./private-update/CoolLamp.ino.bin`. A lamp with a configured device-owned preview update can also advertise the update over its authenticated LAN API.

Keep household imports, private binaries, development databases, generated bundles, and signing settings in local storage.
