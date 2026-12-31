# apk-foundry

A build platform that compiles submitted source code (Android/Gradle first, then Expo and Flet) into signed, installable APKs. It runs real builds, not WebView wrappers.

[![ci](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml/badge.svg)](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml)

**Status: Milestone 6 of 6** (web page, API, queue, live logs, signing, metrics, failure explanations). Android/Gradle, Expo SDK 58 and Flet 1.2 projects.

> **Build strangers' code only on Linux with gVisor (`-Runtime runsc`).** Without it the host kernel is shared. See the [threat model](docs/threat-model.md).

## Quick start (Windows, Docker Desktop)

```powershell
git clone https://github.com/AadyaKulkarni/apk-foundry
cd apk-foundry
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense
```

The APK and `build.log` appear in `out\`. For the web page and API, follow the [Milestone 4 guide](docs/milestones/04-signing.md). The licence flag confirms you accept the [Android SDK terms](https://developer.android.com/studio/terms).

## Docs

- [Architecture](docs/architecture.md)
- [Threat model](docs/threat-model.md)
- [Deployment](docs/deploy.md)
- Guides: [Milestone 1](docs/milestones/01-headless-build.md), [Milestone 2](docs/milestones/02-sandbox.md), [Milestone 3](docs/milestones/03-api.md), [Milestone 4](docs/milestones/04-signing.md), [Milestone 5, Expo](docs/milestones/05-expo.md), [Milestone 5, Flet](docs/milestones/05-flet.md), [Milestone 6](docs/milestones/06-metrics-and-deployment.md)
- Decisions: [containers](docs/decisions/0001-sibling-containers.md), [Gradle wrapper](docs/decisions/0002-ignore-gradle-wrapper.md), [dependency cache](docs/decisions/0003-read-only-dependency-cache.md), [egress](docs/decisions/0004-registry-only-egress.md), [work directories](docs/decisions/0005-memory-backed-work-directories.md), [runner](docs/decisions/0006-worker-drives-the-script.md), [job state](docs/decisions/0007-postgres-owns-job-state.md), [signer](docs/decisions/0008-separate-signer.md), [Expo image](docs/decisions/0009-expo-image.md), [Flet image](docs/decisions/0010-flet-image.md), [metrics](docs/decisions/0011-metrics-from-build-output.md), [explaining failures](docs/decisions/0012-explain-failures-with-rules-first.md)

## Roadmap

1. **Headless Gradle build in Docker** (done)
2. **Sandbox hardening and attack tests** (done)
3. **API, queue, worker, live logs** (done)
4. **Signing service and artifact storage** (done)
5. **Expo and Flet** (done)
6. **Metrics, failure explanations, deployment** (done)
