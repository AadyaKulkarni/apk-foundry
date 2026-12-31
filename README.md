# apk-foundry

Upload a zip or link a GitHub repository, and get back a signed, installable APK. It
compiles the project you submit — Android/Gradle, Expo or Flet — in a sandbox built to
assume that the code is hostile. It does not wrap a website in a WebView.

[![ci](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml/badge.svg)](https://github.com/AadyaKulkarni/apk-foundry/actions/workflows/ci.yml)

**Status: all six milestones built.** Web page, API, queue, worker, live logs, signing
service, artifact storage, metrics and failure explanations. Android/Gradle, Expo SDK 58
and Flet 1.2 projects build end to end in CI, under `runc` and under gVisor.

> **Build other people's code only on Linux with gVisor (`-Runtime runsc`).** Without it
> the host kernel is shared with the build. See the [threat model](docs/threat-model.md).

## What it does

- **Three toolchains.** Gradle (Java or Kotlin), Expo (prebuild, then Gradle), and Flet
  (Python packaged by Flutter). Each has its own image and its own resource limits.
- **A sandbox that is tested, not asserted.** Non-root, read-only root filesystem, all
  capabilities dropped, memory-backed work directories, limits on CPU, memory, disk,
  processes and time, a private network per build, and gVisor. `tests/attacks/` tries a
  fork bomb, filling the disk, flooding the log, reaching the host, and reaching the
  internet; CI runs them on every change, under both runtimes.
- **Registry-only egress.** Builds reach package registries through a proxy that refuses
  everything else, and every request it allowed or refused is recorded against the job.
- **Signing outside the sandbox.** Keys are AES-256-GCM encrypted per owner and package,
  held by a separate service, and used in a container with no network. A build container
  never sees one. The same key is reused for a package, so app updates install.
- **Pre-flight checks.** An unbuildable upload is refused with a reason before it takes
  a queue slot, rather than after twenty minutes of compiling.
- **Live logs that survive a reconnect**, resumable server-sent events backed by a Redis
  stream, scrubbed of anything that looks like a secret.
- **Jobs that survive a worker dying**, with states QUEUED, BUILDING, SIGNING, COMPLETED,
  FAILED, CANCELLED and TIMED_OUT, retried only when the failure was the platform's own.
- **An APK report**: size, SHA-256, package, version, permissions, minimum and target
  SDK, whether it is debuggable, and the signing certificate's fingerprint.
- **Metrics and plain-language failure reasons**, both measured or quoted from the build's
  own output rather than estimated.

## Measured

Every number here was produced by a CI run on a GitHub `ubuntu-24.04` runner and can be
reproduced from the workflows. Runners vary, so treat them as rough.

| | runc | gVisor |
|---|---|---|
| Gradle sample, cold image (two runs) | 86 s, 97 s | — |
| Gradle sample, warm dependency cache | 74 s, 89 s | — |
| Expo sample (two runs each) | 315 s, 478 s | 738 s, 554 s |
| Flet sample | 273 s | 623 s |

Peak memory: 1.2 GB for Gradle, 7.3 GB for Expo, 9.5 GB for Flet. Images: 1.8 GB,
6 GB and 10.3 GB.

## Quick start

A single build, no server, on Windows with Docker Desktop. Give Docker at least 6 GB of
memory first (Settings, Resources, Memory), or the image build runs out of Java heap:

```powershell
git clone https://github.com/AadyaKulkarni/apk-foundry
cd apk-foundry
.\scripts\build-apk.ps1 -Project .\samples\hello-java -AcceptAndroidSdkLicense
```

The APK and `build.log` appear in `out\`. The licence flag confirms you accept the
[Android SDK terms](https://developer.android.com/studio/terms).

The whole platform, locally:

```powershell
docker compose up -d --wait
cd platform
npm ci
Copy-Item .env.example .env     # then put an invite token in it
npm test
npm run api                     # and, in two more windows, npm run worker and npm run signer
```

Then open http://127.0.0.1:8090. To run it on a server, see the
[deployment guide](docs/deploy.md).

## Docs

- [Architecture](docs/architecture.md) — components, job lifecycle, rejected options
- [Threat model](docs/threat-model.md) — what is defended, how it is tested, what is left
- [Deployment](docs/deploy.md) — a single x86_64 Linux host with gVisor
- Build guides: [1 Gradle in Docker](docs/milestones/01-headless-build.md) ·
  [2 sandbox](docs/milestones/02-sandbox.md) · [3 API and queue](docs/milestones/03-api.md) ·
  [4 signing](docs/milestones/04-signing.md) · [5 Expo](docs/milestones/05-expo.md) ·
  [5 Flet](docs/milestones/05-flet.md) ·
  [6 metrics and deployment](docs/milestones/06-metrics-and-deployment.md)
- Decisions: [sibling containers](docs/decisions/0001-sibling-containers.md) ·
  [ignoring the Gradle wrapper](docs/decisions/0002-ignore-gradle-wrapper.md) ·
  [read-only dependency cache](docs/decisions/0003-read-only-dependency-cache.md) ·
  [registry-only egress](docs/decisions/0004-registry-only-egress.md) ·
  [memory-backed work directories](docs/decisions/0005-memory-backed-work-directories.md) ·
  [the worker drives the script](docs/decisions/0006-worker-drives-the-script.md) ·
  [Postgres owns job state](docs/decisions/0007-postgres-owns-job-state.md) ·
  [a separate signer](docs/decisions/0008-separate-signer.md) ·
  [an Expo image](docs/decisions/0009-expo-image.md) ·
  [a Flet image](docs/decisions/0010-flet-image.md) ·
  [metrics from build output](docs/decisions/0011-metrics-from-build-output.md) ·
  [rules before a model](docs/decisions/0012-explain-failures-with-rules-first.md)

## Not done

No public deployment yet, so there are no numbers from a real server and no demo video.
Concurrency has not been load-tested: one worker, one build at a time by default. The
attack tests cover a fixed list, which is evidence rather than proof. Expo and Flet
accept one version each. APKs are built for ARM processors, so an x86 emulator cannot
install them.

## Licence

No licence has been chosen yet, so default copyright applies. The toolchains this
project downloads keep their own licences, and the Android SDK requires accepting
Google's terms.
