# Milestone 1: headless Gradle build in Docker

## What you get

| File | Purpose |
|---|---|
| `docker/Dockerfile` | JDK 17, Gradle 9.9.4, Android SDK (platforms 36 and 37, build-tools 36.0.0), warm cache |
| `docker/build.sh` | Runs inside the container: check, copy, build, verify signature |
| `docker/warmup/` | Throwaway modules that fill the cache |
| `scripts/build-apk.ps1` | Runs a locked-down container from Windows |
| `tests/milestone1.ps1` | The "done when" test |
| `samples/` | Java and Kotlin apps (AGP 9.5.3) |

## Before you start

- Windows with Docker Desktop (WSL 2 backend), running
- About 10 GB free disk
- At least 6 GB of memory available to Docker. With less, add `-Memory 3g`

## Commands (PowerShell)

```powershell
git clone https://github.com/AadyaKulkarni/apk-foundry
cd apk-foundry

# Only if Windows says running scripts is disabled (this window only)
Set-ExecutionPolicy -Scope Process RemoteSigned

# First run also builds the image
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense

# Your own project (dependencies through the registry proxy)
.\scripts\build-apk.ps1 -Project C:\path\to\project -UseRegistries

# Rebuild the image after changing docker\
.\scripts\build-apk.ps1 -Project .\samples\hello-java -Rebuild -AcceptAndroidSdkLicense
```

To try the APK, copy `out\app-debug.apk` to your phone and open it (Android asks you to allow the install), or run `adb install out\app-debug.apk`.

## Done when

```powershell
.\tests\milestone1.ps1 -AcceptAndroidSdkLicense
```

It ends with `Milestone 1: all checks passed`, and a sample APK opens on your phone.

CI runs the same test with PowerShell 7 on Linux. It has **not** been run on Windows, and no APK has been installed on a device yet.

## Likely errors

| You see | Cause and fix |
|---|---|
| `Docker is not running` | Start Docker Desktop and wait for it |
| `java.lang.OutOfMemoryError: Java heap space` while the image is being built | Docker has too little memory. Give it 6 GB or more in Settings, Resources, Memory, or in `.wslconfig` on the WSL2 backend |
| Exit 137 | Out of memory. Give Docker more, or close other apps |
| Exit 124 | Over 15 minutes. Raise `-TimeoutSeconds` |
| `No cached version of ...` | The dependency is not in the image. Use `-UseRegistries` |
| `Failed to find ... android-35` or another SDK version | Only platforms 36 and 37 are installed. Add it to the Dockerfile and use `-Rebuild` |
| Plugin or Gradle incompatibility | The project needs an older toolchain (see decision 0002) |
| Checksum `FAILED` while building the image | Corrupt or changed download. Retry, then check the official checksum before editing it |

## Limits you should know

- Debug APKs only. Each build makes a new debug key, so a new build will not install over the old one: uninstall first. Milestone 4 fixes this.
- Sandbox limits are covered in [Milestone 2](02-sandbox.md).

## Interview questions

1. **Why ignore the project's Gradle wrapper?** Cover: who controls the download URL, reproducibility, and which projects break.
2. **Why is the dependency cache read-only, and why did one big warm-up fail?** Cover: cache poisoning and per-project version resolution.
3. **Why does the host enforce the timeout?** Cover: code inside the container can interfere with a timer that shares its user.
