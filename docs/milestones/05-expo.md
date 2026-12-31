# Milestone 5, part 1: Expo projects

An Expo project (SDK 58) can be uploaded or linked like any other. The server installs its npm packages, runs `expo prebuild`, compiles it and signs the APK.

## Before you start

- Docker needs **10 GB of memory or more**. In CI the sample app peaked at 7.3 GB, so a PC with 8 GB or less is unlikely to manage it.
- The Expo image is 6 GB on disk (measured in CI).

## Commands (PowerShell)

```powershell
Set-ExecutionPolicy -Scope Process RemoteSigned
cd apk-foundry
git pull
# Once: builds the images, then the sample app
.\scripts\build-apk.ps1 -Project .\samples\hello-expo -UseRegistries -AcceptAndroidSdkLicense
```

To use it through the web page, restart `npm run api`, `npm run worker` and `npm run signer` as in the [Milestone 4 guide](04-signing.md). The images have new names, so build `hello-java` once too if the worker says one is missing.

For your own project, give a GitHub link. A zip also works if you leave out `node_modules`.

## Done when

The sample build ends `OK` and `out\app-release.apk` exists. Through the web page the job ends `COMPLETED` with package `dev.apkfoundry.helloexpo`.

The script's APK is signed with React Native's public debug key: fine for trying on your own phone, not for sharing. The web platform re-signs with your own key.

## Measured in CI

Two runs each on GitHub `ubuntu-24.04` runners. They vary a lot, so treat these as rough.

| | runc | gVisor |
|---|---|---|
| Sample app, start to finished APK | 315 s, 478 s | 738 s, 554 s |
| Peak memory | 7.3 GB | 7.5 GB (second run) |

## Likely errors

| You see | Cause and fix |
|---|---|
| `this server builds Expo SDK 58 projects` | Upgrade the project, or use another builder for now |
| `set expo.android.package in app.json` | Add it, for example `com.yourname.app` |
| Exit code 137, or the build stops in a C++ step | Out of memory. Raise Docker's limit |
| Exit code 124 | Over 40 minutes. Pass `-TimeoutSeconds`, or set `APKF_EXPO_TIMEOUT_SECONDS` |
| `npm could not install the dependencies` | A package downloads from somewhere other than npm or Maven, which the proxy refuses |
| The APK will not install on an emulator | It has ARM code only; use a phone or an ARM emulator |

## Not tested

Windows, installing on a phone, a project with a committed `android` folder, `app.config.js`, a project without a lock file, and third-party native modules. Bare React Native without Expo is refused.

## Interview questions

1. **Why is `npm install` as dangerous as the Gradle build, and what contains it?** Cover: lifecycle scripts, the sandbox, the proxy allow-list, and no secrets inside.
2. **Why bake the prebuild template into the image instead of downloading it?** Cover: repeatability, fewer network dependencies, and what it costs when Expo releases a new version.
3. **Why limit the APK to ARM processors?** Cover: build time, size, and who is excluded.
