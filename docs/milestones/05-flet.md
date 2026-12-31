# Milestone 5, part 2: Flet (Python) projects

A Flet project can be uploaded or linked like any other. The server runs `flet build apk`, which packages a Python 3.14 runtime and compiles a Flutter app around it, then signs the result.

## Before you start

- Docker needs **12 GB of memory or more**. In CI the sample app peaked at 9.5 GB.
- The Flet image is **10.3 GB** on disk and took **674 s** to build in CI, on top of the Android image.
- Supported: Flet 1.2, Python 3.14, `arm64-v8a` only. A project pinned to Flet 0.x is refused.

## Commands (PowerShell)

```powershell
Set-ExecutionPolicy -Scope Process RemoteSigned
cd apk-foundry
git pull
# Once: builds the Flet image (slow), then the sample app
.\scripts\build-apk.ps1 -Project .\samples\hello-flet -UseRegistries -AcceptAndroidSdkLicense
```

For the web page, restart `npm run api`, `npm run worker` and `npm run signer` as in the [Milestone 4 guide](04-signing.md).

Your own project needs `main.py` (or `src/main.py`) and `flet` in `pyproject.toml` or `requirements.txt`. Set `[tool.flet] org` and `product` to control the package name.

## Done when

The sample build ends `OK` and an APK appears in `out\`. Through the web page the job ends `COMPLETED` with package `dev.apkfoundry.hello_flet`.

## Measured in CI

One run each on a GitHub `ubuntu-24.04` runner, so treat these as rough.

| | runc | gVisor |
|---|---|---|
| Sample app, start to finished APK | 273 s | 623 s |
| Peak memory | 9.5 GB | not reported: gVisor does not expose the cgroup file |
| Building the image itself | 674 s | 912 s |

## How the sandbox manages it

`flet build` wants to download Flutter, a Python runtime and the Dart packages, from hosts that are not package registries. Three things make that unnecessary:

1. The image builds the sample once and keeps the resulting home directory as a seed. Each build links the large files from it and copies the small ones, so Flutter and the pub cache are already there.
2. The Python plugin asks GitHub for its Android runtime on every build, even when a copy is cached. The build points it at the copy inside the image instead (`SERIOUS_PYTHON_BUILD_DIST`), so GitHub stays blocked.
3. The proxy has a second configuration adding PyPI, pub.dev and Flet's index, used only by Flet builds. `tests/proxy-profiles.sh` checks that the default configuration still refuses them.

## Likely errors

| You see | Cause and fix |
|---|---|
| `this server builds Flet 1.2 projects` | The project pins an older Flet. Upgrade it |
| `which requires-python ... excludes` | The project excludes Python 3.14. Widen `requires-python` |
| `no main.py found` | Add `main.py`, or set the app path under `[tool.flet.app]` |
| Exit code 137, or the build dies in Gradle | Out of memory. Give Docker 12 GB |
| Exit code 124 | Over 40 minutes. Pass `-TimeoutSeconds`, or set `APKF_EXPO_TIMEOUT_SECONDS` |
| `CONNECT refused by proxy` in the log | A package comes from a host the proxy does not allow. Check `out\egress.log` |
| `Read-only file system` under `.pub-cache` | The image's seed is stale. Rebuild it with `-Rebuild` |

## Not tested

Windows, installing on a phone, extra Python dependencies beyond Flet itself, assets, and x86 emulators (these APKs are ARM only).

## Interview questions

1. **A build cannot write to most of its own home directory, yet Flutter needs to. How is that resolved, and what does the design cost?** Cover: the read-only image, links for large files against copies for small ones, memory use, and the staleness problem when a tool writes somewhere new.
2. **Flet builds can reach PyPI and pub.dev, which other builds cannot. Why is that not a hole in the sandbox, and what residual risk remains?** Cover: per-build proxy configuration, the test that proves the default refuses them, and data exfiltration through allowed hosts.
3. **The plugin had a cached copy of its runtime and still asked GitHub for it every build. Why was allowing GitHub the wrong fix?** Cover: who can publish to GitHub, reproducibility, and pinning artefacts into the image.
