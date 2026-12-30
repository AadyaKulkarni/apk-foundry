# apk-foundry

A build platform that compiles submitted source code (Android/Gradle first, then Expo and Flet) into signed, installable APKs. It runs real builds, not WebView wrappers.

[![ci](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml/badge.svg)](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml)

**Status: Milestone 1 of 6** (headless build in Docker). Debug APKs only.

> **Do not build untrusted code with this yet.** The sandbox is hardened and attack-tested in Milestone 2.

## Quick start (Windows, Docker Desktop)

```powershell
git clone https://github.com/AadyaKulkarni/apk-foundry
cd apk-foundry
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense
```

The APK and `build.log` appear in `out\`. The licence flag confirms you accept the [Android SDK terms](https://developer.android.com/studio/terms).

## Docs

- [Architecture](docs/architecture.md)
- [Milestone 1 guide](docs/milestones/01-headless-build.md)
- Decisions: [containers](docs/decisions/0001-sibling-containers.md), [Gradle wrapper](docs/decisions/0002-ignore-gradle-wrapper.md), [dependency cache](docs/decisions/0003-read-only-dependency-cache.md)

## Roadmap

1. **Headless Gradle build in Docker** (done)
2. Sandbox hardening and attack tests
3. API, queue, worker, live logs
4. Signing service and artifact storage
5. Expo, then Flet
6. Metrics, error explainer, deployment
