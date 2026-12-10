# CoolLamp

## Get the CoolLamp app

[![Download CoolLamp on the App Store](https://developer.apple.com/assets/elements/badges/download-on-the-app-store.svg)](https://apps.apple.com/app/id6812785935)

The app is currently available for iOS. The Android app is not yet on Google Play.

A redesigned CoolLamp app is coming soon, with simpler setup, easier controls, and more ways to use your lights.

## Set up your lamp

1. Plug in your CoolLamp and open the app on a nearby iPhone or iPad.
2. Start adding a lamp in the app. When prompted, hold the lamp’s knob until it flashes blue, about six seconds, then let go.
3. Choose your lamp and follow the app’s instructions. Accept the Bluetooth pairing prompt if your phone shows one.

You can control the lamp over Bluetooth while nearby. To use your home network, open the lamp’s Wi-Fi settings in the app and connect it to a **2.4 GHz Wi-Fi network**. The app can set up Wi-Fi over Bluetooth on supported firmware. You can set up and use the lamp without a CoolLamp account.

## Lamp designs and effects

CoolLamp comes in several designs, including Helix, Large Helix, Corkscrew, Edison, and Sonata. Available effects and controls depend on the lamp model and firmware. The app reads the effects from the connected lamp.

Helix-style lamps use a continuous strip that goes up one side and back down the other. On these lamps, the effect center is the physical turn near the top. It can be adjusted separately from the LED count so mirrored effects meet in the right place. Sonata uses one continuous animation path and has no center adjustment.

Sound-reactive effects use a microphone installed in the lamp. Colors, motion, intensity, and sound controls vary by effect. The app also supports saved looks, rooms, and synchronized groups on compatible lamps.

See the [effect catalog](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/effect-catalog.md) and [effect center guide](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/effect-center.md).

## Knob controls

These are the standard gestures in firmware 1.15.14. Older firmware can differ.

| Action | Gesture |
| --- | --- |
| Change effect | Turn the knob while the lamp is on. |
| Adjust brightness | Click once while the lamp is on, then turn. |
| Adjust the first color | Double-click while the lamp is on, then turn. |
| Turn off | Triple-click while the lamp is on. |
| Turn on | Click once while the lamp is off. |
| Open Bluetooth pairing | Hold until the lamp flashes blue, about six seconds, then release. |
| Open the setup hotspot | Release after the orange cue, about three seconds. |

While adjusting brightness or color, click once or wait five seconds to finish. A longer hold can arm a factory reset, so release at the cue for the action you want.

## Web setup and recovery

Use the lamp’s setup hotspot if app setup is unavailable or you need to reconnect the lamp.

1. Hold the knob until the orange cue, then release.
2. Join the lamp’s Wi-Fi network, named `CoolLamp-XXXXXX`.
3. Open [the lamp setup page](http://192.168.4.1/) in your browser. Sign in as `lamp` with the lamp’s access password. On current firmware with factory settings, the password is `coollamp`. If you changed it or use an older custom build, use that lamp’s password.
4. Choose a 2.4 GHz home network and save. Change the factory access password if you still use it.

Once the lamp joins your network, open its local address, usually `http://coollamp-xxxxxx.local/` or the IP address assigned by your router. Use the web interface on a trusted local network.

See [Wi-Fi setup over Bluetooth](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/bluetooth-wifi-setup.md) and [pairing recovery and factory reset](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/recovery-and-center-setup.md).

## Firmware updates

Check for updates in the app or use **Online firmware updates** on the lamp’s web page. Online downloads need internet access. Keep the lamp powered until the update is finished.

For a manual web upload on a compatible ESP32-C3 lamp, use the `CoolLamp.ino.bin` application file from the [firmware releases](https://github.com/jammendolia/CoolLamp/releases/latest). Bootloader, partition, and merged images are for USB service. Some early lamps need a USB partition migration before they can install current firmware.

See the [firmware update guide](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/github-updates.md#verification-and-recovery).

## Hardware and development

Finished lamps are configured for their own LED count and design. For a custom build, count the physical LEDs and calibrate the effect center if the design uses one. The default 500 mA LED budget in the ESP32-C3 firmware is a software estimate. Use a power supply and wiring rated for the hardware.

- [ESP32-C3 wiring diagrams and hardware notes](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/wiring.md)
- [Firmware 1.15.14 source and build tools](https://github.com/jammendolia/CoolLamp/tree/firmware-v1.15.14)
- [Wi-Fi diagnostics](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/docs/wifi-debugging.md)
- [Mobile app development notes](https://github.com/jammendolia/CoolLamp/blob/firmware-v1.15.14/mobile/README.md)

For an ESP32-C3 development build, use the matching firmware tag with Arduino CLI, the ESP32 board core, FastLED, and ESP32RotaryEncoder. Run `node tools/build-firmware.cjs` from that checkout to build with the project’s partition layout and memory settings. `LampSecrets.h` was used by older builds.

Need help with your lamp or the app? [CoolLamp support](https://jammendolia.github.io/CoolLamp/support/).
