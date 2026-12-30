# apk-foundry

A build platform that compiles submitted source code (Android/Gradle first, then Expo and Flet) into signed, installable APKs. It runs real builds, not WebView wrappers.

[![ci](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml/badge.svg)](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml)

**Status: Milestone 2 of 6** (sandboxed builds with attack tests). Debug APKs only.

> **Build strangers' code only on Linux with gVisor (`-Runtime runsc`).** Without it the host kernel is shared. See the [threat model](docs/threat-model.md).

## Quick start (Windows, Docker Desktop)

```powershell
git clone https://github.com/AadyaKulkarni/apk-foundry
cd apk-foundry
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense
```

The APK and `build.log` appear in `out\`. The licence flag confirms you accept the [Android SDK terms](https://developer.android.com/studio/terms).

## Docs

- [Architecture](docs/architecture.md)
- [Threat model](docs/threat-model.md)
- Guides: [Milestone 1](docs/milestones/01-headless-build.md), [Milestone 2](docs/milestones/02-sandbox.md)
- Decisions: [containers](docs/decisions/0001-sibling-containers.md), [Gradle wrapper](docs/decisions/0002-ignore-gradle-wrapper.md), [dependency cache](docs/decisions/0003-read-only-dependency-cache.md), [egress](docs/decisions/0004-registry-only-egress.md), [work directories](docs/decisions/0005-memory-backed-work-directories.md)

## Roadmap

1. **Headless Gradle build in Docker** (done)
2. **Sandbox hardening and attack tests** (done)
3. API, queue, worker, live logs
4. Signing service and artifact storage
5. Expo, then Flet
6. Metrics, error explainer, deployment
