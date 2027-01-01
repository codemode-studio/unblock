---
title: Simulators and phones
description: Use iOS Simulators, Android Emulators and Android phones beside a thread.
---

The **Device** tab in the right panel shows a live phone screen. You can tap and type in it, and an agent can open apps, tap, type and take screenshots to test its work.

## What you can use

| Device                    | Needs                                          |
| ------------------------- | ---------------------------------------------- |
| iOS Simulator             | A Mac with Xcode                               |
| Android Emulator          | The Android SDK and an emulator you've created |
| Android phone             | USB debugging turned on                        |
| iPhone or iPad on Linux   | x86sim installed                               |
| Devices on Expo's servers | An Expo access token, billed by Expo           |
| A shared device pool      | The address and token of a Simlock gateway     |

Devices on [linked machines](/unblock/docs/machines) work too, so you can write code on Linux and test it in a Simulator on your Mac.

The first time you use a device, Unblock downloads the tools it needs to show and control the screen.

## Control the device

The toolbar has buttons for **Home**, **App switcher**, **Rotate**, **Lock** and **Turn off**, and **Back** on Android. **Device frame** shows or hides the phone around its screen.

On Android, **Rotate** turns off the device's Auto-rotate so the screen stays turned. Press it again to get both back.

On an iOS Simulator, an Android Emulator or an Android phone, **Tools** lets you:

- open a link or an app
- change the appearance, text size and color filter, and on iOS Liquid Glass
- turn on accessibility settings such as Reduce Motion and VoiceOver, or Remove animations and TalkBack on Android, or outline what a screen reader sees with **Element frames**
- set a location
- grant or revoke a permission for the app on screen, and on iOS send it a notification
- see what was done to the device lately

An app closes when some of its permissions change.

On Android, a location needs Android 12 or newer, and lasts until you clear it, unplug the phone or Unblock stops. The other changes stay on a phone as if you had made them in its Settings. Android leaves color correction out of screenshots, so an agent can't see it.

## Let an agent test

```text
Open the app in the iOS Simulator, go through sign-up and fix anything that overlaps the keyboard.
```

An agent can change the same settings, so you can ask it to check dark mode or larger text.

A device an agent opens is its own until it's done with it. To keep agents from using devices, turn off **Settings → Devices → Agents can use devices**.
